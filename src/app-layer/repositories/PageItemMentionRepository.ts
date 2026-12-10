/**
 * The work items a page's body names (sub-phase 4.1c; ADR 0006 "Item
 * mention"; owner decision 353), and since 4.2c the work items a canvas's
 * work item shapes name (decision 392): the projection behind "Mentioned in
 * pages and canvases".
 * Written only by the collaboration server's store path from the validated
 * content (`replaceForPage`); read by `GET /work-items/:id/pages`
 * (`pagesNaming`). Every query filters by `tenantId`. Written fresh for
 * Islestone.
 */
import { Prisma } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
import type { RequestContext } from '../types';
import { projectRowVisibilityWhere, type ProjectVisibility } from '../policies/project-visibility';

type Ctx = Pick<RequestContext, 'tenantId'>;

/** A page names at most this many items (the projection's own bound). */
export const MAX_PAGE_ITEM_MENTIONS = 500;

export class PageItemMentionRepository {
    /**
     * Make the page's rows the items it names now: the ids that are work items
     * of the workspace (any other id is dropped: a stale or forged id names
     * nothing), new ones stamped `firstSeenAt`, the dropped ones removed.
     */
    static async replaceForPage(db: PrismaTx, ctx: Ctx, pageId: string, workItemIds: readonly string[]): Promise<{ added: number; removed: number }> {
        const ids = [...new Set(workItemIds)].slice(0, MAX_PAGE_ITEM_MENTIONS);
        const removed = await db.pageItemMention.deleteMany({
            where: { tenantId: ctx.tenantId, pageId, ...(ids.length > 0 ? { workItemId: { notIn: ids } } : {}) },
        });
        if (ids.length === 0) return { added: 0, removed: removed.count };
        // One statement: only ids that are this workspace's items (deleted ones too: a
        // restore brings the chip back), each once.
        const added = await db.$executeRaw(Prisma.sql`
            INSERT INTO "PageItemMention" ("tenantId", "pageId", "workItemId", "firstSeenAt")
            SELECT w."tenantId", ${pageId}, w."id", CURRENT_TIMESTAMP
            FROM "WorkItem" w
            WHERE w."tenantId" = ${ctx.tenantId} AND w."id" IN (${Prisma.join(ids)})
            ON CONFLICT DO NOTHING`);
        return { added, removed: removed.count };
    }

    /**
     * The live pages and canvases that name a work item and the caller may
     * read (decision 342: a workspace page, or a page of a visible live
     * project), newest first, at most `take`, each with its kind (4.2c).
     * Served by `PageItemMention_tenantId_workItemId_idx`.
     */
    static async pagesNaming(db: PrismaTx, ctx: Ctx, v: ProjectVisibility, workItemId: string, take: number) {
        return db.pageItemMention.findMany({
            where: {
                tenantId: ctx.tenantId,
                workItemId,
                page: { tenantId: ctx.tenantId, deletedAt: null, OR: [{ projectId: null }, { project: projectRowVisibilityWhere(v, { includeArchived: true }) }] },
            },
            orderBy: [{ firstSeenAt: 'desc' }, { pageId: 'asc' }],
            take,
            select: { firstSeenAt: true, page: { select: { id: true, title: true, projectId: true, kind: true } } },
        });
    }
}
