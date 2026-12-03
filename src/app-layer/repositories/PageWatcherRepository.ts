/**
 * Page watchers (sub-phase 4.1c; ADR 0006 "Page watcher"; owner decision
 * 364): who hears about a page. A row names an ACTIVE member when written
 * (the caller locks the people first, `MembershipRepository.lockActiveUserIds`);
 * the page and the membership cascade. Every query filters by `tenantId`.
 * Written fresh for Islestone.
 */
import type { PrismaTx } from '@/lib/db-context';
import type { RequestContext } from '../types';

type Ctx = Pick<RequestContext, 'tenantId'>;

/** A page's watchers are read at most this many at once (a bound far above a real page's). */
export const PAGE_WATCHER_TAKE = 2_000;

export class PageWatcherRepository {
    /** Whether `userId` watches the page. */
    static async isWatching(db: PrismaTx, ctx: Ctx, pageId: string, userId: string): Promise<boolean> {
        const row = await db.pageWatcher.findFirst({ where: { tenantId: ctx.tenantId, pageId, userId }, select: { userId: true } });
        return row !== null;
    }

    /** How many people watch the page. */
    static async count(db: PrismaTx, ctx: Ctx, pageId: string): Promise<number> {
        return db.pageWatcher.count({ where: { tenantId: ctx.tenantId, pageId } });
    }

    /** Add people; returns those not watching before (the rest were already). */
    static async addMany(db: PrismaTx, ctx: Ctx, pageId: string, userIds: readonly string[]): Promise<string[]> {
        const unique = [...new Set(userIds)];
        if (unique.length === 0) return [];
        const already = await db.pageWatcher.findMany({
            where: { tenantId: ctx.tenantId, pageId, userId: { in: unique } },
            take: unique.length,
            select: { userId: true },
        });
        const have = new Set(already.map((r) => r.userId));
        const fresh = unique.filter((id) => !have.has(id));
        if (fresh.length === 0) return [];
        await db.pageWatcher.createMany({ data: fresh.map((userId) => ({ tenantId: ctx.tenantId, pageId, userId })), skipDuplicates: true });
        return fresh;
    }

    /** Stop one person watching; whether a row went. */
    static async remove(db: PrismaTx, ctx: Ctx, pageId: string, userId: string): Promise<boolean> {
        const { count } = await db.pageWatcher.deleteMany({ where: { tenantId: ctx.tenantId, pageId, userId } });
        return count > 0;
    }

    /** Who watches the page (at most `PAGE_WATCHER_TAKE`): a new comment rings them (4.1d). */
    static async listUserIds(db: PrismaTx, ctx: Ctx, pageId: string): Promise<string[]> {
        const rows = await db.pageWatcher.findMany({
            where: { tenantId: ctx.tenantId, pageId },
            orderBy: { userId: 'asc' },
            take: PAGE_WATCHER_TAKE,
            select: { userId: true },
        });
        return rows.map((r) => r.userId);
    }
}
