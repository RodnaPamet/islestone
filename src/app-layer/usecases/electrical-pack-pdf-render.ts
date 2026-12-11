/**
 * The render of an electrical design's documentation pack PDF (sub-phase
 * 4.6g; owner decisions 408 and 417; `electrical-pack-pdf.ts` for the request
 * and the read). Reached only by the worker's `electrical-pack-pdf` job
 * (`tests/guards/pdf-renderer-seam.test.ts`): nothing the app serves loads
 * PDFKit or the font.
 *
 * As the requester re-resolved by the job, never the system user: every
 * gate of the request again (`packPage`, `pages.edit`, a person, a writable
 * tree, a store), then one read of the stored projection (its records parsed
 * by the canvas schema), the pack (`electricalPackOf`), the work items the
 * drawing names as the requester may read them, the page's listed files (its
 * datasheets), the files of its underlays, the workspace's name and calendar
 * zone; then, outside any transaction, each underlay to be drawn read from
 * its file's checked preview copy (owner decision 593: never the original,
 * never a held key, through the provider that wrote it, its key asserted the
 * workspace's) and re-encoded by `sharp` as a JPEG sized for its printed
 * size; the PDF drawn with PDFKit and E12's font (`drawElectricalPackPdf`)
 * and streamed to a file in 4.4's staging directory; then one transaction
 * under the page's PDF lock:
 * the previous live PDF removed, a `FileUpload` reserved past the
 * workspace's limits (`GENERATED`, as 4.5c's), the staged file moved under
 * its id, the pending `StoredFile` and the `Attachment` (parent `PAGE`,
 * placement `GENERATED`; at most one live a page by
 * `Attachment_one_live_generated_per_page`) with the underlays it drew and
 * those it could not draw yet (`packUnderlaysJson`, the stale note's), one
 * `ELECTRICAL_PACK_PDF_FILED` entry (ids, the byte count and the underlays
 * counted). The caller queues 4.4's `file-check`: the
 * PDF is hashed and scanned like any upload, and nothing here writes a
 * check's answer.
 *
 * Written fresh for Islestone.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import type { StorageProvider } from '@prisma/client';
import sharp from 'sharp';

import { logEvent } from '../events/audit';
import { formatKey } from '../domain/work-item-key';
import { mayEditPages } from '../policies/page.policies';
import { visibleProjects } from '../policies/project-visibility';
import { ChecklistRecordRepository } from '../repositories/ChecklistRecordRepository';
import { FileRepository } from '../repositories/FileRepository';
import { PageContentRepository } from '../repositories/PageContentRepository';
import { SearchVectorRepository } from '../repositories/SearchVectorRepository';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import type { RequestContext } from '../types';
import { bindUploadInTx, makePendingFileInTx, parentColumnsOf } from './attachment-bind';
import { pdfWhen } from './checklist-record-pdf';
import { drawingItemIds, packPage, type PackGate } from './electrical-pack-pdf';
import { MAX_INPUT_PIXELS } from './file-thumbnail';
import { reserveUploadInTx } from './file-upload';
import { resolveWorkingCalendars } from './working-calendar';
import { canvasContentRecords } from '@/lib/canvas/restore';
import type { CanvasRecord } from '@/lib/canvas/schema';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext, runInTenantReadContext } from '@/lib/db-context';
import {
    electricalPackOf,
    PACK_PDF_UNDERLAY_READ_MAX_BYTES,
    PACK_PDF_UNDERLAYS_MAX,
    PACK_PDF_UNDERLAYS_READ_TOTAL_MAX_BYTES,
    packUnderlayRecord,
    planPackUnderlays,
    type PackUnderlayFile,
    type PackUnderlayLine,
    type PackUnderlayRecord,
} from '@/lib/electrical/pack';
import { ATTACHMENTS_PER_PARENT } from '@/lib/files/attachments';
import { stagedUploadPath, uploadStagingRoot } from '@/lib/files/config';
import { logger } from '@/lib/observability/logger';
import { pdfText } from '@/lib/pdf/checklist-record-document';
import { underlayPixelSizes, type DrawingUnderlayImage } from '@/lib/pdf/electrical-drawing';
import { drawElectricalPackPdf, type ElectricalPackPdfModel, type PackDatasheet } from '@/lib/pdf/electrical-pack-document';
import { SAFE_BOTTOM_Y } from '@/lib/pdf/layout';
import { electricalPackTranslator, PACK_PDF_LANG } from '@/lib/pdf/electrical-pack-labels';
import { CONTENT_WIDTH, createPdfDocument, MARGINS } from '@/lib/pdf/pdfKitFactory';
import { writePdfToFile } from '@/lib/pdf/write-to-file';
import { assertTenantKey, configuredStorageName, getStorageByName } from '@/lib/storage';

export type ElectricalPackPdfOutcome =
    /** Filed: `uploadId` is the upload 4.4's `file-check` takes next. */
    | { outcome: 'FILED'; uploadId: string; attachmentId: string; bytes: number }
    | { outcome: 'NO_STORE' | 'NOT_FOUND' | 'NOT_ELECTRICAL' | 'SETTING_OFF' | 'ARCHIVED' | 'REFUSED' };

function datasheetOf(row: Awaited<ReturnType<typeof FileRepository.pagePackFiles>>[number]): PackDatasheet {
    const f = row.storedFile;
    const state: PackDatasheet['state'] = f.check === 'CLEAN' || (f.check === 'UNCHECKED' && f.allowedAt !== null) ? 'available' : f.check === 'PENDING' ? 'checking' : 'held';
    return { name: f.fileName, bytes: Number(f.byteCount), sha256: f.sha256, state };
}

interface ReadPack {
    model: ElectricalPackPdfModel;
    fileName: string;
    /** The underlays' files, by attachment id: their states and, for one to draw, where its preview copy is. */
    underlayFiles: Map<string, UnderlayFileRow>;
}

/** An underlay's file as the pack reads it, with the key of its preview copy and the provider that wrote it. */
interface UnderlayFileRow extends PackUnderlayFile {
    storedFileId: string;
    previewKey: string | null;
    provider: StorageProvider;
}

function underlayFileOf(row: Awaited<ReturnType<typeof FileRepository.pageUnderlayFiles>>[number]): UnderlayFileRow {
    const f = row.storedFile;
    return {
        name: f.fileName,
        sha256: f.sha256,
        check: f.check,
        allowed: f.allowedAt !== null,
        preview: f.previewKey !== null,
        storedFileId: f.id,
        previewKey: f.previewKey,
        provider: f.provider,
    };
}

async function readPack(db: PrismaTx, ctx: RequestContext, gate: Extract<PackGate, { ok: true }>, madeAt: Date): Promise<ReadPack> {
    const stored = await PageContentRepository.readProjection(db, ctx, gate.pageId);
    const contentJson = stored?.contentJson ?? null;
    const records = [...(contentJson ? (canvasContentRecords(contentJson) ?? new Map<string, CanvasRecord>()) : new Map<string, CanvasRecord>()).values()];
    const pack = electricalPackOf(records);
    const [items, files, underlayRows, workspace, calendars] = await Promise.all([
        WorkItemRepository.refsByIds(db, ctx, await visibleProjects(ctx, db), drawingItemIds(records)),
        FileRepository.pagePackFiles(db, ctx, gate.pageId),
        FileRepository.pageUnderlayFiles(db, ctx, gate.pageId, pack.underlays.flatMap((u) => (u.attachmentId ? [u.attachmentId] : []))),
        ChecklistRecordRepository.workspaceOf(db, ctx),
        resolveWorkingCalendars(db, ctx, []),
    ]);
    const underlayFiles = new Map(underlayRows.map((r) => [r.id, underlayFileOf(r)]));
    const timeZone = calendars.workspace.timeZone;
    const t = electricalPackTranslator();
    const title = pdfText(gate.title, 150).replace(/\n+/g, ' ');
    return {
        model: {
            workspaceName: workspace?.name ?? '',
            pageTitle: gate.title,
            savedAt: gate.contentUpdatedAt ? pdfWhen(gate.contentUpdatedAt, timeZone) : null,
            madeAt: pdfWhen(madeAt, timeZone),
            contentHash: createHash('sha256').update(contentJson ?? '').digest('hex'),
            pack,
            records,
            items: new Map(items.map((i) => [i.id, { key: formatKey(i.project.keyPrefix, i.number), title: i.title }])),
            datasheets: files.slice(0, ATTACHMENTS_PER_PARENT).map(datasheetOf),
            datasheetsNotListed: Math.max(0, files.length - ATTACHMENTS_PER_PARENT),
            underlays: planPackUnderlays(pack.underlays, underlayFiles, { max: PACK_PDF_UNDERLAYS_MAX }),
            underlayImages: new Map(),
        },
        fileName: t('pack.fileName', { title: title || t('pack.heading') }),
        underlayFiles,
    };
}

// ─── Underlays (owner decision 593) ───────────────────────────────────────

/** An underlay's picture is re-encoded for this density at its printed size, so the PDF stays small. */
export const PACK_PDF_UNDERLAY_DPI = 150;
/** And never more than this many pixels an edge (4.4b's preview copies are at most 2,560). */
export const PACK_PDF_UNDERLAY_EDGE_PX = 2560;
/** The most room the drawing has on its page: the scale read for it is never below the one it is drawn at. */
const DRAWING_ROOM = { width: CONTENT_WIDTH, height: SAFE_BOTTOM_Y - MARGINS.top };

/** Thrown for a preview copy past {@link PACK_PDF_UNDERLAY_READ_MAX_BYTES}: the underlay is past the PDF's limits. */
class PastLimit extends Error {}

/**
 * Read one underlay's checked preview copy: only a derived object of this
 * workspace (`assertTenantKey`; a key under `held/` or `files/`, the
 * original's, is refused before anything is read), through the provider that
 * wrote it, at most `max` bytes.
 */
async function readPreviewCopy(ctx: RequestContext, file: UnderlayFileRow, max: number): Promise<Buffer> {
    if (!file.previewKey) throw new Error('no preview copy');
    const parsed = assertTenantKey(file.previewKey, ctx.tenantId);
    if (parsed.area !== 'derived' || parsed.storedFileId !== file.storedFileId || !file.previewKey.endsWith('.preview')) throw new Error('not a preview copy');
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of getStorageByName(file.provider).readStream(file.previewKey)) {
        const buf = chunk as Buffer;
        total += buf.length;
        if (total > max) throw new PastLimit('past the read limit');
        chunks.push(buf);
    }
    return Buffer.concat(chunks);
}

/**
 * The pictures of the underlays to draw (owner decision 593), read outside
 * any transaction: each drawn line's file's preview copy read once (at most
 * {@link PACK_PDF_UNDERLAY_READ_MAX_BYTES} a copy and
 * {@link PACK_PDF_UNDERLAYS_READ_TOTAL_MAX_BYTES} in all) and re-encoded as
 * a JPEG on white sized for its printed size at
 * {@link PACK_PDF_UNDERLAY_DPI}. A copy that cannot be read or decoded is
 * named `unreadable`, one past the limits `overLimit`; either is not drawn.
 */
export async function prepareUnderlays(
    ctx: RequestContext,
    model: Pick<ElectricalPackPdfModel, 'records' | 'underlays'>,
    files: ReadonlyMap<string, UnderlayFileRow>,
): Promise<{ lines: PackUnderlayLine[]; images: Map<string, DrawingUnderlayImage> }> {
    const lines = model.underlays.map((l) => ({ ...l }));
    const toDraw = lines.filter((l) => l.state === 'drawn' && l.attachmentId !== null);
    const sizes = underlayPixelSizes(model.records, new Set(toDraw.map((l) => l.shapeId)), DRAWING_ROOM, { dpi: PACK_PDF_UNDERLAY_DPI, maxEdge: PACK_PDF_UNDERLAY_EDGE_PX });
    // The size each picture is re-encoded to: the largest any shape drawing it needs.
    const wanted = new Map<string, { width: number; height: number }>();
    for (const l of toDraw) {
        const size = sizes.get(l.shapeId) ?? { width: PACK_PDF_UNDERLAY_EDGE_PX, height: PACK_PDF_UNDERLAY_EDGE_PX };
        const had = wanted.get(l.attachmentId!);
        wanted.set(l.attachmentId!, had ? { width: Math.max(had.width, size.width), height: Math.max(had.height, size.height) } : size);
    }
    const pictures = new Map<string, Buffer | 'unreadable' | 'overLimit'>();
    let read = 0;
    for (const [attachmentId, size] of wanted) {
        const file = files.get(attachmentId);
        if (!file) {
            pictures.set(attachmentId, 'unreadable');
            continue;
        }
        const room = PACK_PDF_UNDERLAYS_READ_TOTAL_MAX_BYTES - read;
        if (room <= 0) {
            pictures.set(attachmentId, 'overLimit');
            continue;
        }
        try {
            // guardrail-allow: n+1 — one stored object per underlay drawn, at most PACK_PDF_UNDERLAYS_MAX.
            const bytes = await readPreviewCopy(ctx, file, Math.min(PACK_PDF_UNDERLAY_READ_MAX_BYTES, room));
            read += bytes.length;
            const data = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS, animated: false, failOn: 'error' })
                .resize({ width: size.width, height: size.height, fit: 'inside', withoutEnlargement: true })
                .flatten({ background: '#ffffff' })
                .jpeg({ quality: 75, mozjpeg: false })
                .toBuffer();
            pictures.set(attachmentId, data);
        } catch (err) {
            pictures.set(attachmentId, err instanceof PastLimit ? 'overLimit' : 'unreadable');
            logger.info('electrical pack PDF: an underlay was not drawn', {
                component: 'electrical',
                attachmentId,
                reason: err instanceof PastLimit ? 'overLimit' : 'unreadable',
                error: err instanceof Error ? err.name : 'unknown',
            });
        }
    }
    const images = new Map<string, DrawingUnderlayImage>();
    for (const l of toDraw) {
        const picture = pictures.get(l.attachmentId!);
        if (Buffer.isBuffer(picture)) images.set(l.shapeId, { attachmentId: l.attachmentId!, data: picture });
        else l.state = picture ?? 'unreadable';
    }
    return { lines, images };
}

/** Render the model to a file; its size in bytes. */
export async function renderElectricalPackPdfToFile(model: ElectricalPackPdfModel, file: string, generatedAt: Date = new Date()): Promise<number> {
    const t = electricalPackTranslator();
    const doc = createPdfDocument({
        workspaceName: model.workspaceName,
        title: t('pack.documentTitle', { title: pdfText(model.pageTitle, 200).replace(/\n+/g, ' ') }),
        generatedAt: generatedAt.toISOString(),
        lang: PACK_PDF_LANG,
        contentHash: model.contentHash,
    });
    drawElectricalPackPdf(doc, model, t);
    return writePdfToFile(doc, file);
}

async function removeQuietly(file: string): Promise<void> {
    await unlink(file).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') logger.warn('electrical pack PDF: a staged file was not deleted', { component: 'electrical', code: err.code });
    });
}

/**
 * Render and file one canvas's pack PDF. `ctx` is the requester, re-resolved
 * by the job; a person who may no longer change the canvas, or a canvas that
 * no longer qualifies, files nothing. The caller enqueues `file-check` for a
 * `FILED` outcome's upload.
 */
export async function renderElectricalPackPdf(ctx: RequestContext, pageId: string, opts: { now?: () => Date } = {}): Promise<ElectricalPackPdfOutcome> {
    if (!mayEditPages(ctx) || ctx.apiKeyId) return { outcome: 'REFUSED' };
    const storageName = configuredStorageName();
    if (!storageName) return { outcome: 'NO_STORE' };
    const now = (opts.now ?? (() => new Date()))();
    const read = await runInTenantReadContext(ctx, async (db) => {
        const gate = await packPage(db, ctx, pageId);
        if (!gate.ok) return gate.outcome;
        if (gate.archived) return 'ARCHIVED' as const;
        return readPack(db, ctx, gate, now);
    });
    if (typeof read === 'string') return { outcome: read };
    const prepared = await prepareUnderlays(ctx, read.model, read.underlayFiles);
    const model: ElectricalPackPdfModel = { ...read.model, underlays: prepared.lines, underlayImages: prepared.images };
    const underlays: PackUnderlayRecord = packUnderlayRecord(prepared.lines, read.underlayFiles);

    await mkdir(uploadStagingRoot(), { recursive: true, mode: 0o700 });
    const temp = path.join(uploadStagingRoot(), `pdf-${randomUUID()}.pdf`);
    const staged: { path: string | null } = { path: null };
    try {
        const bytes = await renderElectricalPackPdfToFile(model, temp, now);
        const filed = await runInTenantContext(ctx, async (db) => {
            await FileRepository.lockPagePdf(db, ctx, pageId);
            const gate = await packPage(db, ctx, pageId);
            if (!gate.ok) return { outcome: gate.outcome };
            if (gate.archived) return { outcome: 'ARCHIVED' as const };
            // The previous PDF goes in the same transaction: one live PDF a page.
            const previous = await FileRepository.livePagePdf(db, ctx, gate.pageId);
            if (previous) {
                await FileRepository.softDeleteAttachment(db, ctx, previous.id, { workItemId: null, pageId: gate.pageId }, now);
                // The search seam's rule for every removal: a PDF's name was never indexed, so this removes nothing.
                await SearchVectorRepository.removeForSource(db, ctx, { kind: 'attachmentName', attachmentId: previous.id, workItemId: null, pageId: gate.pageId, commentId: null });
            }
            const upload = await reserveUploadInTx(
                db,
                ctx,
                {
                    parent: 'PAGE',
                    placement: 'GENERATED',
                    workItemId: null,
                    commentId: null,
                    pageId: gate.pageId,
                    intakeRequestId: null,
                    checkResultId: null,
                    checklistRecordId: null,
                    fileName: read.fileName,
                    byteCount: BigInt(bytes),
                    completed: true,
                },
                now,
            );
            staged.path = stagedUploadPath(upload.id);
            await rename(temp, staged.path);
            const file = await makePendingFileInTx(db, ctx, upload, storageName, now);
            if (!file) throw new Error('electrical pack PDF: the new upload could not be claimed');
            const bound = await bindUploadInTx(db, ctx, {
                storedFileId: file.id,
                createdByUserId: upload.uploadedByUserId,
                fileName: upload.fileName,
                parent: parentColumnsOf(upload),
                fileCheck: file.check,
                byteCount: file.byteCount,
                packUnderlays: underlays,
            });
            await logEvent(db, ctx, {
                action: 'ELECTRICAL_PACK_PDF_FILED',
                entityType: 'Page',
                entityId: gate.pageId,
                details: "An electrical design's documentation pack PDF was filed",
                detailsJson: { category: 'entity_lifecycle', entityName: 'Attachment', operation: 'created' },
                metadata: {
                    attachmentId: bound.id,
                    uploadId: upload.id,
                    storedFileId: file.id,
                    byteCount: bytes,
                    replacedAttachmentId: previous?.id ?? null,
                    underlaysDrawn: underlays.drawn.length,
                    underlaysNotDrawn: model.underlays.filter((l) => l.state !== 'drawn').length,
                },
            });
            return { outcome: 'FILED' as const, uploadId: upload.id, attachmentId: bound.id, bytes };
        });
        if (filed.outcome !== 'FILED') {
            if (staged.path) await removeQuietly(staged.path);
            await removeQuietly(temp);
        }
        logger.info('electrical pack PDF', { component: 'electrical', pageId, outcome: filed.outcome, ...(filed.outcome === 'FILED' ? { bytes: filed.bytes } : {}) });
        return filed;
    } catch (err) {
        await removeQuietly(temp);
        if (staged.path) await removeQuietly(staged.path);
        throw err;
    }
}
