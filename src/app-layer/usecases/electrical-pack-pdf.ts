/**
 * An electrical design's documentation pack PDF: the request and the read
 * (sub-phase 4.6g; owner decisions 408 and 417; the 4.6 map's "Outputs
 * (decision 408)", plan item 7 and "Rules no decision names (4.6g, as
 * built)"; `docs/electrical.md`, "The documentation pack and its PDF"). The
 * render is `electrical-pack-pdf-render.ts`, which only the worker reaches.
 *
 *   - **The request** (`POST /pages/:pageId/electrical-pdf`, `pages.edit`): a
 *     person who may change the canvas asks for its PDF. The canvas must be
 *     an electrical design one, readable, in a writable tree, its workspace's
 *     "Electrical design" setting on and a store configured. Audited
 *     `PAGE_EXPORTED` (`reason: 'pdf'`) as 4.1e's exports are; the route then
 *     queues `electrical-pack-pdf`, at most one a page a minute.
 *   - **The read** (`GET /pages/:pageId/electrical-pdf`, `pages.view`): the
 *     live PDF as the page's files read it (`attachmentDataOf`), whether it is
 *     stale (the drawing stored after it, or, by what the PDF recorded of its
 *     underlays, a drawn underlay's file no longer drawable or one it could
 *     not draw now drawable: owner decision 593), and whether the caller may
 *     ask for one (`viewer.request`, asked here).
 *
 * The PDF is downloaded through the page's own file route
 * (`/pages/:pageId/files/:attachmentId`), which reads any of the page's
 * attachments under `pages.view`; it is never listed among the page's files
 * and never removed by a person (`removePageAttachment` refuses it).
 *
 * Written fresh for Islestone.
 */
import { logEvent } from '../events/audit';
import { assertActingAsPerson } from '../policies/person-only.policies';
import { assertCanEditPages, assertCanReadPages, mayEditPages } from '../policies/page.policies';
import { visibleProjects } from '../policies/project-visibility';
import { ElectricalDesignSettingsRepository } from '../repositories/ElectricalDesignSettingsRepository';
import { FileRepository } from '../repositories/FileRepository';
import type { RequestContext } from '../types';
import { attachmentDataOf, namesOf, storageOff } from './attachment';
import { loadReadablePage } from './page';
import { WORK_ITEM_SHAPE_TYPE, type CanvasRecord } from '@/lib/canvas/schema';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext, runInTenantReadContext } from '@/lib/db-context';
import { packUnderlaysChanged, parsePackUnderlayRecord } from '@/lib/electrical/pack';
import { ELECTRICAL_SHAPE_TYPE } from '@/lib/electrical/spec';
import { ConflictError, notFound } from '@/lib/errors/types';
import type { AttachmentData } from '@/lib/files/attachments';
import { configuredStorageName } from '@/lib/storage';

/** At most this many work items the drawing names are read for their keys (a canvas holds at most 2,000 shapes). */
const DRAWING_ITEMS_MAX = 2_000;

/** `GET /pages/:pageId/electrical-pdf`. */
export interface ElectricalPackPdfData {
    /** The live PDF, as the page's files read it; `null` when none was made. */
    pdf: AttachmentData | null;
    /** The drawing was stored after the PDF was made. */
    stale: boolean;
    viewer: { request: boolean };
}

// ─── The gate ──────────────────────────────────────────────────────────────

export type PackGate = { ok: true; pageId: string; title: string; archived: boolean; contentUpdatedAt: Date | null } | { ok: false; outcome: 'NOT_FOUND' | 'NOT_ELECTRICAL' | 'SETTING_OFF' };

/** The page, readable, an electrical design canvas, its workspace's setting on. */
export async function packPage(db: PrismaTx, ctx: RequestContext, pageId: string): Promise<PackGate> {
    let read;
    try {
        read = await loadReadablePage(db, ctx, await visibleProjects(ctx, db), pageId);
    } catch {
        return { ok: false, outcome: 'NOT_FOUND' };
    }
    const { page, scope } = read;
    if (page.kind !== 'CANVAS' || page.canvasKind !== 'ELECTRICAL_DESIGN') return { ok: false, outcome: 'NOT_ELECTRICAL' };
    if (!(await ElectricalDesignSettingsRepository.enabled(db, ctx))) return { ok: false, outcome: 'SETTING_OFF' };
    return { ok: true, pageId: page.id, title: page.title, archived: scope.kind === 'project' && scope.archived, contentUpdatedAt: page.contentUpdatedAt };
}

function refusal(outcome: 'NOT_FOUND' | 'NOT_ELECTRICAL' | 'SETTING_OFF' | 'ARCHIVED'): Error {
    if (outcome === 'NOT_FOUND') return notFound('Page not found', { reason: 'PAGE_NOT_FOUND' });
    if (outcome === 'NOT_ELECTRICAL') return notFound('This page has no documentation pack.', { reason: 'NOT_ELECTRICAL_DESIGN' });
    if (outcome === 'SETTING_OFF') return new ConflictError('Electrical design is off in this workspace.', { reason: 'ELECTRICAL_DESIGN_OFF' });
    return new ConflictError('This project is archived. Unarchive it to change its pages.', { reason: 'PROJECT_ARCHIVED' });
}

/** Who may ask for the PDF: a person who may change the canvas, in a writable tree, with a store configured. */
function mayRequest(ctx: RequestContext, gate: Extract<PackGate, { ok: true }>): boolean {
    return mayEditPages(ctx) && !ctx.apiKeyId && !gate.archived && configuredStorageName() !== null;
}

// ─── The request and the read ──────────────────────────────────────────────

/** `POST /pages/:pageId/electrical-pdf` (module docblock). The caller queues the job. */
export async function requestElectricalPackPdf(ctx: RequestContext, pageId: string): Promise<{ requested: true; pageId: string }> {
    assertCanEditPages(ctx);
    assertActingAsPerson(ctx, 'Making a documentation pack PDF');
    const gate = await runInTenantReadContext(ctx, (db) => packPage(db, ctx, pageId));
    if (!gate.ok) throw refusal(gate.outcome);
    if (gate.archived) throw refusal('ARCHIVED');
    if (configuredStorageName() === null) throw storageOff();
    await runInTenantContext(ctx, (db) =>
        logEvent(db, ctx, {
            action: 'PAGE_EXPORTED',
            entityType: 'Page',
            entityId: gate.pageId,
            details: 'Asked for the documentation pack as a PDF',
            detailsJson: { category: 'data_lifecycle', operation: 'exported', recordCount: 1, model: 'Page', reason: 'pdf' },
            metadata: { format: 'pdf' },
        }),
    );
    return { requested: true, pageId: gate.pageId };
}

/** `GET /pages/:pageId/electrical-pdf` (module docblock). */
export async function getElectricalPackPdf(ctx: RequestContext, pageId: string): Promise<ElectricalPackPdfData> {
    assertCanReadPages(ctx);
    return runInTenantReadContext(ctx, async (db) => {
        const gate = await packPage(db, ctx, pageId);
        if (!gate.ok) throw refusal(gate.outcome);
        const row = await FileRepository.livePagePdf(db, ctx, gate.pageId);
        const pdf = row ? attachmentDataOf(ctx, row, await namesOf(db, ctx, [row]), false) : null;
        let stale = row !== null && gate.contentUpdatedAt !== null && gate.contentUpdatedAt.getTime() > row.createdAt.getTime();
        const underlays = row && !stale ? parsePackUnderlayRecord(row.packUnderlaysJson) : null;
        if (underlays && underlays.drawn.length + underlays.waiting.length > 0) {
            const files = await FileRepository.pageUnderlayFiles(db, ctx, gate.pageId, [...underlays.drawn, ...underlays.waiting]);
            stale = packUnderlaysChanged(
                underlays,
                new Map(
                    files.map((f) => [
                        f.id,
                        { name: '', sha256: f.storedFile.sha256, check: f.storedFile.check, allowed: f.storedFile.allowedAt !== null, preview: f.storedFile.previewKey !== null },
                    ]),
                ),
            );
        }
        return { pdf, stale, viewer: { request: mayRequest(ctx, gate) } };
    });
}

/** The work item ids the drawing names: its symbols' links and its work item shapes. */
export function drawingItemIds(records: readonly CanvasRecord[]): string[] {
    const ids = new Set<string>();
    for (const r of records) {
        if (r.typeName !== 'shape') continue;
        const props = r.props as { workItemId?: unknown };
        if ((r.type === ELECTRICAL_SHAPE_TYPE || r.type === WORK_ITEM_SHAPE_TYPE) && typeof props.workItemId === 'string') ids.add(props.workItemId);
    }
    return [...ids].sort().slice(0, DRAWING_ITEMS_MAX);
}
