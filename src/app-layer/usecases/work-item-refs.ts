/**
 * The work-item references in pages (sub-phase 4.1c; docs/pages.md,
 * "Mentions, embeds and links"; docs/porting/maps/4.1.md, "Work-item mentions
 * and embeds (decision 353; 4.1c)"):
 *
 *   - `getWorkItemRefs`: the chips' read (`GET /work-items/refs?ids=`, at most
 *     100 ids): one statement over `WorkItem` with `deletedAt` and visibility,
 *     each id answered with its current key, title, state, assignee, due date
 *     and review mark, or `{ id, access: 'none' }` alike for a missing,
 *     deleted or invisible item.
 *   - `listPagesMentioningItem`: "Mentioned in pages and canvases" (`GET
 *     /work-items/:id/pages`): the live pages and canvases the caller may read
 *     that name the item (`PageItemMention`: a text page's mention, a
 *     canvas's work item shape since 4.2c), each with its kind, newest first,
 *     at most 50; empty, with `readsPages: false`, for a caller without
 *     `pages.view`.
 *
 * Nothing stored or audited (reads). Written fresh for Islestone.
 */
import { reviewSummaryOf } from '../domain/review-steps';
import { formatKey } from '../domain/work-item-key';
import { dateOnlyKey } from '../notifications/work-item-due';
import { assertCanReadWorkItems } from '../policies/work-item.policies';
import { mayReadPages } from '../policies/page.policies';
import { visibleProjects } from '../policies/project-visibility';
import { PageItemMentionRepository } from '../repositories/PageItemMentionRepository';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import type { RequestContext } from '../types';
import { loadVisibleItem } from './work-item-shared';
import { runInTenantReadContext } from '@/lib/db-context';
import { badRequest } from '@/lib/errors/types';
import { MENTIONING_PAGES_MAX, WORK_ITEM_REFS_MAX, type MentioningPages, type WorkItemRef } from '@/lib/work-items/refs';

export async function getWorkItemRefs(ctx: RequestContext, ids: readonly string[]): Promise<{ refs: WorkItemRef[] }> {
    assertCanReadWorkItems(ctx);
    const unique = [...new Set(ids)];
    if (unique.length > WORK_ITEM_REFS_MAX) throw badRequest(`At most ${WORK_ITEM_REFS_MAX} work items at once.`, { reason: 'TOO_MANY_REFS' });
    if (unique.length === 0) return { refs: [] };
    const rows = await runInTenantReadContext(ctx, async (db) => WorkItemRepository.refsByIds(db, ctx, await visibleProjects(ctx, db), unique));
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
        refs: unique.map((id): WorkItemRef => {
            const r = byId.get(id);
            if (!r) return { id, access: 'none' };
            return {
                id,
                access: 'read',
                key: formatKey(r.project.keyPrefix, r.number),
                title: r.title,
                stateName: r.state.name,
                stateCategory: r.stateCategory,
                assigneeId: r.assigneeId,
                dueDate: r.dueDate ? dateOnlyKey(r.dueDate) : null,
                review: reviewSummaryOf(
                    r.reviewRounds.map((round) => ({
                        number: round.number,
                        status: round.status,
                        stepCount: round._count.steps,
                        steps: round.steps.map((st) => ({ name: st.name, dueOn: st.dueOn ? dateOnlyKey(st.dueOn) : null, pendingCount: st._count.reviewers })),
                    })),
                ),
            };
        }),
    };
}

export async function listPagesMentioningItem(ctx: RequestContext, workItemId: string): Promise<MentioningPages> {
    assertCanReadWorkItems(ctx);
    return runInTenantReadContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        await loadVisibleItem(db, ctx, v, workItemId);
        if (!mayReadPages(ctx)) return { pages: [], readsPages: false };
        const rows = await PageItemMentionRepository.pagesNaming(db, ctx, v, workItemId, MENTIONING_PAGES_MAX);
        return {
            pages: rows.map((r) => ({ id: r.page.id, title: r.page.title, kind: r.page.kind, projectId: r.page.projectId, firstSeenAt: r.firstSeenAt.toISOString() })),
            readsPages: true,
        };
    });
}
