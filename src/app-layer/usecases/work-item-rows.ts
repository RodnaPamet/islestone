/**
 * The rows read (sub-phase 4.3a; docs/live-updates.md, "Placing a changed
 * item"; owner decision 430): the list rows of up to 100 changed items, in
 * one statement over `WorkItem` with `deletedAt` and visibility, each id
 * answered with the list row (`toWorkItemDto`) or `{ id, access: 'none' }`
 * alike for a missing, deleted or invisible item. A change notice names ids
 * only; this read is where a client learns what changed, under the reader's
 * own key and visibility. Nothing stored or audited (a read).
 *
 * Written fresh for Islestone, on 4.1c's refs read (`work-item-refs.ts`).
 */
import { assertCanReadWorkItems } from '../policies/work-item.policies';
import { visibleProjects } from '../policies/project-visibility';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import type { RequestContext } from '../types';
import { toWorkItemDto, withAttachmentCounts, type WorkItemListDto } from './work-item-shared';
import { runInTenantReadContext } from '@/lib/db-context';
import { badRequest } from '@/lib/errors/types';
import { WORK_ITEM_ROWS_MAX } from '@/lib/work-items/rows';

/** One answered id (the client's shape is `WorkItemRowAnswer` in `@/lib/work-items/rows`). */
export type WorkItemRowsAnswer = (WorkItemListDto & { access: 'read' }) | { id: string; access: 'none' };

export async function getWorkItemRows(ctx: RequestContext, ids: readonly string[]): Promise<{ rows: WorkItemRowsAnswer[] }> {
    assertCanReadWorkItems(ctx);
    const unique = [...new Set(ids)];
    if (unique.length > WORK_ITEM_ROWS_MAX) throw badRequest(`At most ${WORK_ITEM_ROWS_MAX} work items at once.`, { reason: 'TOO_MANY_ROWS' });
    if (unique.length === 0) return { rows: [] };
    // The paperclip's count (owner decision 517) is read after the rows, in the same read context.
    const rows = await runInTenantReadContext(ctx, async (db) =>
        withAttachmentCounts(db, ctx, (await WorkItemRepository.rowsByIds(db, ctx, await visibleProjects(ctx, db), unique)).map(toWorkItemDto)),
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
        rows: unique.map((id): WorkItemRowsAnswer => {
            const r = byId.get(id);
            return r ? { ...r, access: 'read' } : { id, access: 'none' };
        }),
    };
}
