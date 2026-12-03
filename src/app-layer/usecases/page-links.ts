/**
 * Page links and page watching (sub-phase 4.1c; docs/pages.md, "Mentions,
 * embeds and links" and "Watching a page"; owner decisions 353 and 364):
 *
 *   - `getPageRefs` (`GET /pages/refs?ids=`, `pages.view`, at most 100): a
 *     page link's chip, the page's current title, or "No access" alike for a
 *     missing, deleted or unreadable page.
 *   - `getPageMentions` (`GET /pages/:id/mentions`, `pages.view`): the
 *     people the page's body has recorded (decision 354), which a person
 *     chip asks before it draws a chip; any other mention node reads as
 *     plain text, as 2.7d's unrecorded tokens do.
 *   - `getPageWatch`, `watchPage`, `unwatchPage` (`GET`/`PUT`/`DELETE
 *     /pages/:id/watch`, `pages.view`): anyone who may read a page may watch
 *     it or stop watching (decision 364). Audited `PAGE_WATCHER_ADDED` /
 *     `PAGE_WATCHER_REMOVED` with `self: true`.
 *
 * Written fresh for Islestone.
 */
import { logEvent } from '../events/audit';
import { assertCanReadPages } from '../policies/page.policies';
import { visibleProjects } from '../policies/project-visibility';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { MentionRepository } from '../repositories/MentionRepository';
import { PageRepository } from '../repositories/PageRepository';
import { PageWatcherRepository } from '../repositories/PageWatcherRepository';
import type { RequestContext } from '../types';
import { loadReadablePage } from './page';
import { runInTenantContext, runInTenantReadContext } from '@/lib/db-context';
import { badRequest } from '@/lib/errors/types';
import { PAGE_REFS_MAX, type PageMentionsData, type PageRefData, type PageWatchData } from '@/lib/pages/types';
import { isTenantSystemUserId } from '@/lib/tenant-system-user';

export async function getPageRefs(ctx: RequestContext, ids: readonly string[]): Promise<{ refs: PageRefData[] }> {
    assertCanReadPages(ctx);
    const unique = [...new Set(ids)];
    if (unique.length > PAGE_REFS_MAX) throw badRequest(`At most ${PAGE_REFS_MAX} pages at once.`, { reason: 'TOO_MANY_REFS' });
    if (unique.length === 0) return { refs: [] };
    const rows = await runInTenantReadContext(ctx, async (db) => PageRepository.refsByIds(db, ctx, await visibleProjects(ctx, db), unique));
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
        refs: unique.map((id): PageRefData => {
            const r = byId.get(id);
            return r ? { id, access: 'read', title: r.title, projectId: r.projectId } : { id, access: 'none' };
        }),
    };
}

export async function getPageMentions(ctx: RequestContext, pageId: string): Promise<PageMentionsData> {
    assertCanReadPages(ctx);
    return runInTenantReadContext(ctx, async (db) => {
        const { page } = await loadReadablePage(db, ctx, await visibleProjects(ctx, db), pageId);
        return { mentions: [...(await MentionRepository.listForPage(db, ctx, page.id))].sort() };
    });
}

export async function getPageWatch(ctx: RequestContext, pageId: string): Promise<PageWatchData> {
    assertCanReadPages(ctx);
    return runInTenantReadContext(ctx, async (db) => {
        await loadReadablePage(db, ctx, await visibleProjects(ctx, db), pageId);
        const [watching, watchers] = await Promise.all([
            PageWatcherRepository.isWatching(db, ctx, pageId, ctx.userId),
            PageWatcherRepository.count(db, ctx, pageId),
        ]);
        return { watching, watchers };
    });
}

async function changeWatch(ctx: RequestContext, pageId: string, watch: boolean): Promise<PageWatchData> {
    assertCanReadPages(ctx);
    if (isTenantSystemUserId(ctx.userId)) throw badRequest('Only a member watches a page.', { reason: 'NOT_A_MEMBER' });
    return runInTenantContext(ctx, async (db) => {
        const { page } = await loadReadablePage(db, ctx, await visibleProjects(ctx, db), pageId);
        let changed: boolean;
        if (watch) {
            // The watcher row names the member: read FOR KEY SHARE first (Hardening H2, issue #109).
            const present = await MembershipRepository.lockActiveUserIds(db, ctx, [ctx.userId]);
            if (present.size === 0) throw badRequest('Only an active member watches a page.', { reason: 'NOT_A_MEMBER' });
            changed = (await PageWatcherRepository.addMany(db, ctx, pageId, [ctx.userId])).length > 0;
        } else {
            changed = await PageWatcherRepository.remove(db, ctx, pageId, ctx.userId);
        }
        if (changed) {
            await logEvent(db, ctx, {
                action: watch ? 'PAGE_WATCHER_ADDED' : 'PAGE_WATCHER_REMOVED',
                entityType: 'Page',
                entityId: pageId,
                details: watch ? `Watching the page ${page.title}` : `Stopped watching the page ${page.title}`,
                detailsJson: {
                    category: 'relationship',
                    operation: watch ? 'linked' : 'unlinked',
                    sourceEntity: 'Page',
                    sourceId: pageId,
                    targetEntity: 'TenantMembership',
                    targetId: ctx.userId,
                    relation: 'watcher',
                },
                metadata: { watcherUserId: ctx.userId, self: true },
            });
        }
        return { watching: watch, watchers: await PageWatcherRepository.count(db, ctx, pageId) };
    });
}

export function watchPage(ctx: RequestContext, pageId: string): Promise<PageWatchData> {
    return changeWatch(ctx, pageId, true);
}

export function unwatchPage(ctx: RequestContext, pageId: string): Promise<PageWatchData> {
    return changeWatch(ctx, pageId, false);
}
