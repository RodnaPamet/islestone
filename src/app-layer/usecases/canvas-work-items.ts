/**
 * "Create work items" from a canvas's shapes (sub-phase 4.2c; decision 393;
 * `docs/canvas.md`, "Work items on the canvas").
 *
 * `POST /pages/:pageId/canvas/work-items` takes the project, the type, the
 * fields every row shares and one row per selected shape (its id and its
 * title) or, on an electrical design canvas (4.6d, decision 409), per bill
 * of materials line (its key; `LINE_NOT_ELECTRICAL` on any other canvas). The route holds `work_items.create`; this usecase also asks
 * `pages.edit` on the canvas (a refusal past the route's key, audited
 * `AUTHZ_DENIED` as a page comment's is) and `projects.view`. Then, in the
 * project's create queue (decision 174) and one transaction, every row goes
 * through `createWorkItemInTx`, the create path's one in-transaction core,
 * so each item is numbered, placed, checked against its type's field set,
 * audited `WORK_ITEM_CREATED` with `fromCanvasPageId` and given its type's
 * review defaults exactly as a create from the dialog is. All or nothing: a
 * field-set gap on any row is 400 `FIELD_SET_UNMET` naming that row and its
 * shape, and nothing is written. One `WORK_ITEMS_CREATED_FROM_CANVAS` names
 * the count, the page and the project, never a title.
 *
 * After the commit: each item's bells (`emitCreatedItemBells`, the intake
 * accept's order), the assignee's calendar push, and `canvas.items_created`.
 * The response pairs each shape id (or line key) with its new item; the
 * canvas itself is changed by the person's own editor, never here (decision
 * 393's A: the client converts the shapes, or links a symbol, in its Yjs
 * session).
 *
 * Written fresh for Islestone.
 */
import { logEvent } from '../events/audit';
import { mayEditPages } from '../policies/page.policies';
import { assertCanCreateWorkItem } from '../policies/work-item.policies';
import { mayReadWorkConfig } from '../policies/work-config.policies';
import { visibleProjects } from '../policies/project-visibility';
import type { RequestContext } from '../types';
import { enqueueCalendarSync } from './calendar-sync-enqueue';
import { FIELD_HIDDEN, FIELD_SET_UNMET } from './field-set';
import { loadReadablePage } from './page';
import { inProjectSequenceQueue } from './project-sequence-queue';
import { createWorkItemInTx, emitCreatedItemBells } from './work-item';
import type { WorkItemDto } from './work-item-shared';
import { appendAuditEntryOrQueue } from '@/lib/audit';
import { CANVAS_ITEM_TITLE_MAX } from '@/lib/canvas/work-items';
import { runInTenantContext } from '@/lib/db-context';
import { AppError, ConflictError, badRequest, forbidden } from '@/lib/errors/types';
import { recordCanvasItemsCreated } from '@/lib/observability/metrics';
import type { CreateCanvasWorkItemsInput } from '@/lib/schemas/canvas';
import { sanitizePlainText } from '@/lib/security/sanitize';


export interface CanvasCreatedItem {
    /** The row's shape, or (`line`) its bill of materials line: exactly one. */
    shapeId?: string;
    line?: string;
    workItemId: string;
    key: string;
    title: string;
}

/** A refusal past the route's key (`work_items.create`), audited as a page comment's is. */
async function refuse(ctx: RequestContext, pageId: string, reason: 'CANVAS_EDIT_REQUIRED' | 'PROJECTS_VIEW_REQUIRED', message: string): Promise<never> {
    await appendAuditEntryOrQueue({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        actorType: ctx.apiKeyId ? 'API_KEY' : 'USER',
        entity: 'Page',
        entityId: pageId,
        action: 'AUTHZ_DENIED',
        details: 'Create work items from a canvas refused',
        detailsJson: { category: 'access', event: 'authz_denied', reason, role: ctx.role },
        requestId: ctx.requestId,
        metadataJson: { role: ctx.role, verb: 'create_work_items', parent: 'canvas' },
    });
    throw forbidden(message);
}

/** A row's source: its shape, or its bill of materials line (4.6d). */
type RowSource = { shapeId: string } | { line: string };
const sourceOf = (item: CreateCanvasWorkItemsInput['items'][number]): RowSource => ('shapeId' in item ? { shapeId: item.shapeId } : { line: item.line });

/** Each title sanitised and held to 200 characters, a 400 naming the row otherwise; each shape or line once. */
function cleanTitles(items: CreateCanvasWorkItemsInput['items']): Array<{ source: RowSource; title: string }> {
    const seen = new Set<string>();
    return items.map((item, row) => {
        const source = sourceOf(item);
        const key = 'shapeId' in source ? `shape:${source.shapeId}` : `line:${source.line}`;
        if (seen.has(key)) throw badRequest('Each shape or line may appear once.', { reason: 'SHAPE_REPEATED', row, ...source });
        seen.add(key);
        const title = sanitizePlainText(item.title).replace(/\s+/g, ' ').trim();
        if (!title) throw badRequest(`Row ${row + 1} needs a title.`, { reason: 'TITLE_EMPTY', row, ...source });
        if (Array.from(title).length > CANVAS_ITEM_TITLE_MAX) {
            throw badRequest(`Row ${row + 1}'s title is longer than ${CANVAS_ITEM_TITLE_MAX} characters.`, { reason: 'TITLE_TOO_LONG', row, ...source });
        }
        return { source, title };
    });
}

/** A field-set refusal on one row, named by the row and its shape or line (decision 393). */
function namingRow(err: unknown, row: number, source: RowSource): unknown {
    if (!(err instanceof AppError)) return err;
    const details = err.details as { reason?: unknown; fields?: unknown } | undefined;
    if (details?.reason !== FIELD_SET_UNMET && details?.reason !== FIELD_HIDDEN) return err;
    return badRequest(`Row ${row + 1}: ${err.message}`, { ...details, row, ...source });
}

export async function createWorkItemsFromCanvas(ctx: RequestContext, pageId: string, input: CreateCanvasWorkItemsInput): Promise<{ items: CanvasCreatedItem[] }> {
    assertCanCreateWorkItem(ctx);
    if (!mayEditPages(ctx)) await refuse(ctx, pageId, 'CANVAS_EDIT_REQUIRED', 'You do not have permission to change this canvas.');
    if (!mayReadWorkConfig(ctx)) await refuse(ctx, pageId, 'PROJECTS_VIEW_REQUIRED', 'You do not have permission to view projects.');
    const rows = cleanTitles(input.items);
    const { items: _items, ...shared } = input;

    const created = await inProjectSequenceQueue(ctx.tenantId, input.projectId, () =>
        runInTenantContext(
            ctx,
            async (db) => {
                const v = await visibleProjects(ctx, db);
                const { page, scope } = await loadReadablePage(db, ctx, v, pageId);
                if (page.kind !== 'CANVAS') throw badRequest('Work items are made from a canvas\'s shapes.', { reason: 'NOT_A_CANVAS' });
                if (scope.kind === 'project' && scope.archived) {
                    throw new ConflictError('The project is archived; unarchive it to change its canvases.', { reason: 'PROJECT_ARCHIVED' });
                }
                // A bill of materials line is an electrical design's alone (4.6d).
                const lineRow = rows.findIndex((r) => 'line' in r.source);
                if (lineRow >= 0 && page.canvasKind !== 'ELECTRICAL_DESIGN') {
                    throw badRequest('Only an electrical design has bill of materials lines.', { reason: 'LINE_NOT_ELECTRICAL', row: lineRow });
                }
                const out: Array<{ source: RowSource; item: WorkItemDto }> = [];
                for (const [row, r] of rows.entries()) {
                    try {
                        // guardrail-allow: n+1 — one create per shape, at most BULK_MAX, all in this transaction (decision 393).
                        const item = await createWorkItemInTx(db, ctx, { ...shared, title: r.title }, { metadata: { fromCanvasPageId: page.id } });
                        out.push({ source: r.source, item });
                    } catch (err) {
                        throw namingRow(err, row, r.source);
                    }
                }
                await logEvent(db, ctx, {
                    action: 'WORK_ITEMS_CREATED_FROM_CANVAS',
                    entityType: 'Page',
                    entityId: page.id,
                    details: `Created ${out.length} work items from the canvas's shapes`,
                    detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'created' },
                    metadata: { pageId: page.id, projectId: input.projectId, count: out.length, workItemIds: out.map((o) => o.item.id) },
                });
                return out;
            },
            // One create's statements times up to 100 rows (`tests/perf/statements.test.ts`).
            { timeout: 30_000 },
        ),
    );

    // After the commit: each item's bells, then the assignee's calendar (3.3b).
    for (const { item } of created) await emitCreatedItemBells(ctx, item);
    await enqueueCalendarSync(ctx, { userIds: [input.assigneeId ?? null] });
    recordCanvasItemsCreated(created.length);
    return { items: created.map(({ source, item }) => ({ ...source, workItemId: item.id, key: item.key, title: item.title })) };
}
