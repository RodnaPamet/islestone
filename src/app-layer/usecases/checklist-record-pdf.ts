/**
 * A completed checklist record's PDF: rendered once and filed through 4.4's
 * file path (sub-phase 4.5c; docs/porting/maps/4.5.md, "The PDF"; owner
 * decision 474; ADR 0018).
 *
 * Run by the `checklist-record-pdf` job in the worker, as the workspace's
 * system user:
 *
 *   1. read the completed record whole (one read transaction): its version's
 *      sections and checks, every result (the removed ones too), the live
 *      sign-offs, the evidence files, the people's names, the items' keys and
 *      the workspace calendar's zone;
 *   2. re-encode the images it embeds (an available image's stripped preview
 *      copy, never the original, as JPEG through `sharp`; at most
 *      `PDF_IMAGES_MAX` in the whole PDF), outside any transaction;
 *   3. draw it (`drawChecklistRecordPdf`) and stream it to a file in 4.4's
 *      staging directory, never holding it whole;
 *   4. in one transaction under the record's row lock: a `FileUpload`
 *      reserved past the workspace's limits (`GENERATED`), the staged file
 *      moved under its id, the pending `StoredFile` and the `Attachment`
 *      (parent `CHECKLIST_RECORD`, placement `GENERATED`), one
 *      `CHECKLIST_RECORD_PDF_FILED` entry and the record's notice. The caller
 *      then enqueues 4.4's `file-check`: the bytes are hashed and scanned
 *      like any upload, and nothing here writes a check's answer.
 *
 * **Once per record.** A record with a live PDF is not rendered again
 * (`FILED_ALREADY`, decided under the record's lock, so two runs file one
 * PDF), with one exception: a PDF whose check ended UNCHECKED and that no
 * Owner allowed is rendered once more (`rerender`), the first removed in the
 * same transaction (decision 474's "re-rendered once").
 *
 * Written fresh for Islestone.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import { appLink } from '../notifications/app-link';
import { ChecklistRecordRepository } from '../repositories/ChecklistRecordRepository';
import { FileRepository } from '../repositories/FileRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { SearchVectorRepository } from '../repositories/SearchVectorRepository';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import { formatKey } from '../domain/work-item-key';
import { logEvent } from '../events/audit';
import type { RequestContext } from '../types';
import { bindUploadInTx, makePendingFileInTx, parentColumnsOf } from './attachment-bind';
import { reserveUploadInTx } from './file-upload';
import { resolveWorkingCalendars } from './working-calendar';
import { recordPage } from '@/lib/checklists/record-types';
import { checklistRecordPdfLabels, checklistRecordPdfWords, PDF_LANG } from '@/lib/checklists/pdf-labels';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext } from '@/lib/db-context';
import { uploadStagingRoot, stagedUploadPath } from '@/lib/files/config';
import { logger } from '@/lib/observability/logger';
import {
    drawChecklistRecordPdf,
    fillLabel,
    PDF_IMAGES_MAX,
    type ChecklistRecordPdfModel,
    type PdfEvidenceFile,
    type PdfFileState,
    type PdfImage,
} from '@/lib/pdf/checklist-record-document';
import { createPdfDocument } from '@/lib/pdf/pdfKitFactory';
import { writePdfToFile } from '@/lib/pdf/write-to-file';
import { configuredStorageName, getStorageByName, type StorageProviderName } from '@/lib/storage';

/** A record's PDFs, the removed one of a re-render included: at most the first render and its one re-render. */
export const PDF_RENDERS_MAX = 2;
/** An embedded image's longest edge, in pixels, once re-encoded. */
export const PDF_IMAGE_EDGE_PX = 1200;
/** A preview copy larger than this is not read (it is listed, not embedded). */
const PREVIEW_READ_MAX_BYTES = 40 * 1024 * 1024;

export type ChecklistRecordPdfOutcome =
    /** Filed: `uploadId` is the upload 4.4's `file-check` takes next. */
    | { outcome: 'FILED'; uploadId: string; attachmentId: string; bytes: number }
    | { outcome: 'FILED_ALREADY' | 'NOT_COMPLETED' | 'NOT_FOUND' | 'NO_STORE' | 'NOT_DUE' };

// ─── Reading the record ─────────────────────────────────────────────────────

interface EvidenceRow {
    id: string;
    checkResultId: string | null;
    storedFile: {
        id: string;
        fileName: string;
        byteCount: bigint;
        sha256: string | null;
        check: 'PENDING' | 'CLEAN' | 'QUARANTINED' | 'UNCHECKED';
        allowedAt: Date | null;
        storageKey: string | null;
        contentType: string | null;
        previewKey: string | null;
        provider: string;
    };
}

/** An image the PDF would embed: an available file's stripped preview copy. */
interface ImageWanted {
    id: string;
    provider: string;
    previewKey: string;
}

interface ReadRecord {
    model: ChecklistRecordPdfModel;
    images: ImageWanted[];
    fileName: string;
    projectId: string;
    version: number;
}

function stateOf(f: EvidenceRow['storedFile']): PdfFileState {
    if (f.check === 'UNCHECKED' && f.allowedAt) return 'ALLOWED';
    return f.check;
}

/** "10 Dec 2026, 14:05 (Europe/Sofia)": the moment in the workspace calendar's zone, named. */
export function pdfWhen(at: Date, timeZone: string): string {
    const text = new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
    return `${text} (${timeZone})`;
}

/** The day of a moment in a zone, `YYYY-MM-DD`. */
function dayIn(at: Date, timeZone: string): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

async function readRecord(db: PrismaTx, ctx: RequestContext, recordId: string): Promise<ReadRecord | 'NOT_FOUND' | 'NOT_COMPLETED'> {
    const header = await ChecklistRecordRepository.header(db, ctx, { kind: 'ALL' }, recordId);
    if (!header) return 'NOT_FOUND';
    if (header.status !== 'COMPLETED' || !header.completedAt || !header.completedByUserId || !header.contentHash) return 'NOT_COMPLETED';
    const [sections, checks, results, signOffs, evidence, workspace, calendars] = await Promise.all([
        ChecklistRecordRepository.versionSections(db, ctx, header.versionId),
        ChecklistRecordRepository.versionChecks(db, ctx, header.versionId),
        ChecklistRecordRepository.results(db, ctx, header.id),
        ChecklistRecordRepository.signOffs(db, ctx, header.id, { live: true }),
        ChecklistRecordRepository.evidenceFilesOf(db, ctx, header.id),
        ChecklistRecordRepository.workspaceOf(db, ctx),
        resolveWorkingCalendars(db, ctx, []),
    ]);
    const timeZone = calendars.workspace.timeZone;
    const removedRows = results.filter((r) => r.removedInVersionNumber !== null);
    const [removedChecks, parties, items] = await Promise.all([
        ChecklistRecordRepository.checksByIds(db, ctx, removedRows.map((r) => r.checkId)),
        MembershipRepository.partiesOf(db, ctx, [
            ...new Set([header.startedByUserId, header.completedByUserId, ...results.map((r) => r.recordedByUserId), ...signOffs.flatMap((s) => (s.signedByUserId ? [s.signedByUserId] : []))]),
        ]),
        WorkItemRepository.refsByIds(db, ctx, { kind: 'ALL' }, [...new Set([header.workItemId, ...results.map((r) => r.workItemId)].filter((id): id is string => id !== null))]),
    ]);
    const words = checklistRecordPdfWords();
    const names = new Map(parties.map((p) => [p.userId, p.name]));
    // A person no longer a member reads "Former member"; one with no name, "(no name)".
    const nameOf = (userId: string) => (names.has(userId) ? (names.get(userId) ?? words.unnamed) : words.formerMember);
    const itemOf = new Map(items.map((i) => [i.id, { key: formatKey(i.project.keyPrefix, i.number), title: i.title }]));
    const refOf = (id: string) => itemOf.get(id) ?? { key: null, title: null };

    // Evidence in result order; images chosen in the order they are drawn.
    const files = new Map<string, EvidenceRow[]>();
    for (const a of evidence as EvidenceRow[]) {
        if (!a.checkResultId) continue;
        files.set(a.checkResultId, [...(files.get(a.checkResultId) ?? []), a]);
    }
    const images: ImageWanted[] = [];
    const evidenceOf = (resultId: string): PdfEvidenceFile[] =>
        (files.get(resultId) ?? []).map((a) => {
            const f = a.storedFile;
            const image = f.check === 'CLEAN' && f.previewKey !== null && (f.contentType ?? '').startsWith('image/');
            const embed = image && images.length < PDF_IMAGES_MAX;
            if (embed) images.push({ id: f.id, provider: f.provider, previewKey: f.previewKey! });
            return {
                name: f.fileName,
                bytes: Number(f.byteCount),
                sha256: f.sha256,
                state: stateOf(f),
                imageId: embed ? f.id : null,
                imageOmitted: image && !embed,
            };
        });

    const liveByCheck = new Map(results.filter((r) => r.removedInVersionNumber === null).map((r) => [r.checkId, r]));
    const signOffBySection = new Map(signOffs.map((s) => [s.sectionId, s]));
    const counts = { checks: checks.length, passed: 0, failed: 0, notApplicable: 0, itemsOpened: 0 };
    for (const r of liveByCheck.values()) {
        if (r.value === 'PASSED') counts.passed++;
        else if (r.value === 'FAILED') counts.failed++;
        else counts.notApplicable++;
        if (r.workItemOpenedHere) counts.itemsOpened++;
    }
    const model: ChecklistRecordPdfModel = {
        workspaceName: workspace?.name ?? '',
        checklistName: header.checklistName,
        versionNumber: header.versionNumber,
        recordName: header.name,
        projectName: header.projectName,
        workItem: header.workItemId ? refOf(header.workItemId) : null,
        startedBy: nameOf(header.startedByUserId),
        startedAt: pdfWhen(header.startedAt, timeZone),
        completedBy: nameOf(header.completedByUserId),
        completedAt: pdfWhen(header.completedAt, timeZone),
        counts,
        link: appLink(`/t/${workspace?.slug ?? ''}${recordPage(header.id)}`),
        contentHash: header.contentHash,
        sections: sections.map((s) => {
            const signOff = signOffBySection.get(s.id);
            return {
                title: s.title,
                signOff:
                    signOff?.signedAt && signOff.signedByUserId && signOff.resultsHash
                        ? { signedBy: nameOf(signOff.signedByUserId), signedAt: pdfWhen(signOff.signedAt, timeZone), resultsHash: signOff.resultsHash }
                        : null,
                checks: checks
                    .filter((c) => c.sectionId === s.id)
                    .flatMap((c) => {
                        const r = liveByCheck.get(c.id);
                        if (!r) return [];
                        return [
                            {
                                title: c.title,
                                value: r.value,
                                remark: r.remark,
                                recordedBy: nameOf(r.recordedByUserId),
                                recordedAt: pdfWhen(r.recordedAt, timeZone),
                                workItem: r.workItemId ? { ...refOf(r.workItemId), openedHere: r.workItemOpenedHere } : null,
                                evidence: evidenceOf(r.id),
                            },
                        ];
                    }),
            };
        }),
        removed: [],
    };
    const removedCheck = new Map(removedChecks.map((c) => [c.id, c]));
    model.removed = removedRows
        .sort((a, b) => a.removedInVersionNumber! - b.removedInVersionNumber! || a.recordedAt.getTime() - b.recordedAt.getTime())
        .map((r) => ({
            sectionTitle: removedCheck.get(r.checkId)?.section.title ?? '',
            checkTitle: removedCheck.get(r.checkId)?.title ?? '',
            removedInVersionNumber: r.removedInVersionNumber!,
            value: r.value,
            remark: r.remark,
            recordedBy: nameOf(r.recordedByUserId),
            recordedAt: pdfWhen(r.recordedAt, timeZone),
            evidence: evidenceOf(r.id),
        }));
    const fileName = fillLabel(words.fileName, { checklist: header.checklistName, name: header.name ?? dayIn(header.completedAt, timeZone) });
    return { model, images, fileName, projectId: header.projectId, version: header.version };
}

// ─── Images ─────────────────────────────────────────────────────────────────

async function readBounded(provider: string, key: string): Promise<Buffer | null> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of getStorageByName(provider as StorageProviderName).readStream(key)) {
        const buf = chunk as Buffer;
        total += buf.length;
        if (total > PREVIEW_READ_MAX_BYTES) return null;
        chunks.push(buf);
    }
    return Buffer.concat(chunks);
}

/** Each wanted image re-encoded to JPEG; one that cannot be read is listed and not embedded. */
async function prepareImages(wanted: readonly ImageWanted[], recordId: string): Promise<Map<string, PdfImage>> {
    const out = new Map<string, PdfImage>();
    for (const w of wanted) {
        try {
            // guardrail-allow: n+1 — one stored object per embedded image, at most PDF_IMAGES_MAX.
            const bytes = await readBounded(w.provider, w.previewKey);
            if (!bytes) continue;
            const { data, info } = await sharp(bytes, { limitInputPixels: 100_000_000, animated: false, failOn: 'error' })
                .resize({ width: PDF_IMAGE_EDGE_PX, height: PDF_IMAGE_EDGE_PX, fit: 'inside', withoutEnlargement: true })
                .flatten({ background: '#ffffff' })
                .jpeg({ quality: 72, mozjpeg: false })
                .toBuffer({ resolveWithObject: true });
            out.set(w.id, { data, width: info.width, height: info.height });
        } catch (err) {
            logger.info('checklist record PDF: an image was not embedded', { component: 'checklists', recordId, storedFileId: w.id, error: err instanceof Error ? err.name : 'unknown' });
        }
    }
    return out;
}

// ─── Rendering and filing ───────────────────────────────────────────────────

/** Render the model to a file in the staging directory; its size in bytes. */
export async function renderChecklistRecordPdfToFile(model: ChecklistRecordPdfModel, images: ReadonlyMap<string, PdfImage>, file: string, generatedAt: Date = new Date()): Promise<number> {
    const doc = createPdfDocument({
        workspaceName: model.workspaceName,
        title: fillLabel(checklistRecordPdfWords().documentTitle, { checklist: model.checklistName }),
        generatedAt: generatedAt.toISOString(),
        lang: PDF_LANG,
        contentHash: model.contentHash,
    });
    drawChecklistRecordPdf(doc, model, checklistRecordPdfLabels(), images);
    return writePdfToFile(doc, file);
}

async function removeQuietly(file: string): Promise<void> {
    await unlink(file).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') logger.warn('checklist record PDF: a staged file was not deleted', { component: 'checklists', code: err.code });
    });
}

interface PdfState {
    live: Array<{ id: string; storedFile: { check: string; allowedAt: Date | null } }>;
    total: number;
}

function pdfStateOf(rows: Awaited<ReturnType<typeof ChecklistRecordRepository.generatedPdfsOf>>): PdfState {
    return { live: rows.filter((r) => r.deletedAt === null), total: rows.length };
}

/** Whether a run may render: the first PDF, or the one re-render of an UNCHECKED PDF nobody allowed. */
function renderDue(state: PdfState, rerender: boolean): 'DUE' | 'FILED_ALREADY' | 'NOT_DUE' {
    if (!rerender) return state.live.length === 0 ? 'DUE' : 'FILED_ALREADY';
    const only = state.live[0];
    if (state.live.length !== 1 || state.total !== 1 || !only) return 'NOT_DUE';
    return only.storedFile.check === 'UNCHECKED' && only.storedFile.allowedAt === null ? 'DUE' : 'NOT_DUE';
}

/**
 * Render and file one record's PDF. `ctx` is the workspace's system user.
 * The caller enqueues `file-check` for a `FILED` outcome's upload.
 */
export async function renderChecklistRecordPdf(ctx: RequestContext, recordId: string, opts: { rerender?: boolean; now?: () => Date } = {}): Promise<ChecklistRecordPdfOutcome> {
    const rerender = opts.rerender === true;
    const storageName = configuredStorageName();
    if (!storageName) return { outcome: 'NO_STORE' };
    const read = await runInTenantContext(ctx, async (db) => {
        const due = renderDue(pdfStateOf(await ChecklistRecordRepository.generatedPdfsOf(db, ctx, recordId)), rerender);
        if (due !== 'DUE') return due;
        return readRecord(db, ctx, recordId);
    });
    if (typeof read === 'string') return { outcome: read };

    const images = await prepareImages(read.images, recordId);
    await mkdir(uploadStagingRoot(), { recursive: true, mode: 0o700 });
    const temp = path.join(uploadStagingRoot(), `pdf-${randomUUID()}.pdf`);
    // Where the bytes were moved inside the filing transaction, so a failure removes them.
    const staged: { path: string | null } = { path: null };
    try {
        const now = (opts.now ?? (() => new Date()))();
        const bytes = await renderChecklistRecordPdfToFile(read.model, images, temp, now);
        const filed = await runInTenantContext(ctx, async (db) => {
            if (!(await ChecklistRecordRepository.lock(db, ctx, recordId))) return { outcome: 'NOT_FOUND' as const };
            if (!(await ChecklistRecordRepository.isCompleted(db, ctx, recordId))) return { outcome: 'NOT_COMPLETED' as const };
            const state = pdfStateOf(await ChecklistRecordRepository.generatedPdfsOf(db, ctx, recordId));
            const due = renderDue(state, rerender);
            if (due !== 'DUE') return { outcome: due };
            // The re-render replaces the PDF its check could not finish.
            const replaced = rerender ? state.live[0]!.id : null;
            if (replaced) {
                await FileRepository.softDeleteAttachment(db, ctx, replaced, { workItemId: null, pageId: null }, now);
                // The search seam's rule for every removal: a PDF's name was never indexed, so this removes nothing.
                await SearchVectorRepository.removeForSource(db, ctx, { kind: 'attachmentName', attachmentId: replaced, workItemId: null, pageId: null, commentId: null });
            }
            const upload = await reserveUploadInTx(
                db,
                ctx,
                {
                    parent: 'CHECKLIST_RECORD',
                    placement: 'GENERATED',
                    workItemId: null,
                    commentId: null,
                    pageId: null,
                    intakeRequestId: null,
                    checkResultId: null,
                    checklistRecordId: recordId,
                    fileName: read.fileName,
                    byteCount: BigInt(bytes),
                    completed: true,
                },
                now,
            );
            staged.path = stagedUploadPath(upload.id);
            await rename(temp, staged.path);
            const file = await makePendingFileInTx(db, ctx, upload, storageName, now);
            if (!file) throw new Error('checklist record PDF: the new upload could not be claimed');
            const bound = await bindUploadInTx(db, ctx, {
                storedFileId: file.id,
                createdByUserId: upload.uploadedByUserId,
                fileName: upload.fileName,
                parent: parentColumnsOf(upload),
                fileCheck: file.check,
                byteCount: file.byteCount,
            });
            await logEvent(db, ctx, {
                action: 'CHECKLIST_RECORD_PDF_FILED',
                entityType: 'ChecklistRecord',
                entityId: recordId,
                details: "A checklist record's PDF was filed",
                detailsJson: { category: 'entity_lifecycle', entityName: 'Attachment', operation: 'created' },
                metadata: { attachmentId: bound.id, uploadId: upload.id, storedFileId: file.id, byteCount: bytes, images: images.size, rerender, replacedAttachmentId: replaced },
            });
            ChecklistRecordRepository.touchedPdf(db, ctx, { id: recordId, projectId: read.projectId, version: read.version });
            return { outcome: 'FILED' as const, uploadId: upload.id, attachmentId: bound.id, bytes };
        });
        if (filed.outcome !== 'FILED') {
            if (staged.path) await removeQuietly(staged.path);
            await removeQuietly(temp);
        }
        logger.info('checklist record PDF', { component: 'checklists', recordId, outcome: filed.outcome, rerender, ...(filed.outcome === 'FILED' ? { bytes: filed.bytes, images: images.size } : {}) });
        return filed;
    } catch (err) {
        await removeQuietly(temp);
        if (staged.path) await removeQuietly(staged.path);
        throw err;
    }
}

