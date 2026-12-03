/**
 * Person mentions in a page's body (sub-phase 4.1c; docs/pages.md,
 * "Mentions, embeds and links"; docs/porting/maps/4.1.md, "Person mentions
 * (decision 354; 4.1c)"; owner decisions 129, 130, 354 and 364).
 *
 *   - `recordPageMentionsInTx` runs inside the collaboration server's store
 *     (`storePageContent`), in its transaction. The server names who the
 *     page's mention nodes name now and, for each node new since the last
 *     store, the person whose Yjs client inserted it (`src/collab/attribution.ts`).
 *     A node is recorded as THAT person's write (decision 129): they must
 *     resolve as an ACTIVE member who edits pages and reads this one; the
 *     people they name are recorded only when each is an ACTIVE member with
 *     `pages.view` who may read the page (`pageMentionableAmong`, 2.7d's
 *     rules for a page); the rest stay unrecorded (no chip's row, no bell),
 *     as an unrecorded token did in 2.7d. Rows of people the page no longer
 *     names are removed. A newly mentioned person (never the author) watches
 *     the page. Audited `PAGE_MENTIONED` (as the author) and
 *     `PAGE_MENTIONS_REMOVED` (as the system user: a removal has no author
 *     the server can prove), ids only.
 *   - `emitPageMentionBells`, after the commit: the `PAGE_MENTIONED` bell and,
 *     by preference, the immediate email, naming who and which page, never
 *     the text (decision 130).
 *
 * Written fresh for Islestone, after 2.7d's `mention.ts`.
 */
import { logEvent } from '../events/audit';
import { createPageMentionNotifications } from '../notifications/page-mention';
import { enqueueEmail } from '../notifications/enqueue';
import { memberDeliveries } from '../notifications/settings';
import { mayEditPages } from '../policies/page.policies';
import { resolveProjectVisibility, visibleProjects } from '../policies/project-visibility';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { MentionRepository } from '../repositories/MentionRepository';
import { PageWatcherRepository } from '../repositories/PageWatcherRepository';
import type { RequestContext } from '../types';
import { writesAsPerson } from './mention';
import { loadReadablePage } from './page';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { logger } from '@/lib/observability/logger';
import { tenantPagePath } from '@/lib/pages/paths';
import { permissionsForMembership } from '@/lib/permissions';

/** What the collaboration server says about a store's person mentions. */
export interface PageMentionInput {
    /** Everybody the page's mention nodes name now, within the validated projection. */
    named: readonly string[];
    /** Each node new since the last store: who it names and whose client inserted it. */
    added: ReadonlyArray<{ userId: string; authorUserId: string }>;
}

/** The bells to ring after the commit: one author, the people they newly mentioned. */
export interface PageMentionNotice {
    author: RequestContext;
    userIds: string[];
}

export interface PageRef {
    id: string;
    projectId: string | null;
    title: string;
}

function people(n: number): string {
    return n === 1 ? 'a person' : `${n} people`;
}

/**
 * The people among `userIds` who may be mentioned on a page of `projectId`
 * (NULL: a workspace page): ACTIVE members holding `pages.view` whose role
 * sees the project (decision 342). The caller has read them `FOR KEY SHARE`.
 */
export async function pageMentionableAmong(db: PrismaTx, ctx: RequestContext, projectId: string | null, userIds: readonly string[]): Promise<Set<string>> {
    const memberships = await MembershipRepository.activeMembershipsWithRoles(db, ctx, userIds);
    const out = new Set<string>();
    for (const m of memberships) {
        if (!permissionsForMembership(m).pages.view) continue;
        if (projectId === null) {
            out.add(m.userId);
            continue;
        }
        const v = resolveProjectVisibility({ role: m.customRole?.baseRole ?? m.role, membershipRole: m.role });
        if (v.kind === 'ALL' || v.projectIds.includes(projectId)) out.add(m.userId);
    }
    return out;
}

/** May this author's write record mentions on the page (a person who edits pages and reads this one)? */
async function authorMayRecord(db: PrismaTx, author: RequestContext, pageId: string): Promise<boolean> {
    if (!writesAsPerson(author) || !mayEditPages(author)) return false;
    try {
        const { scope } = await loadReadablePage(db, author, await visibleProjects(author, db), pageId);
        return !(scope.kind === 'project' && scope.archived);
    } catch {
        return false;
    }
}

/**
 * Bring the page's `Mention` rows to what its body names, recording new ones
 * as their authors' writes. `authors` maps each author's id to their resolved
 * context (`null`: no longer resolves, and records nothing). `sys` is the
 * store's system context.
 */
export async function recordPageMentionsInTx(
    db: PrismaTx,
    sys: RequestContext,
    page: PageRef,
    input: PageMentionInput,
    authors: ReadonlyMap<string, RequestContext | null>,
): Promise<PageMentionNotice[]> {
    const named = new Set(input.named);
    const recorded = await MentionRepository.listForPage(db, sys, page.id);
    const remove = [...recorded].filter((id) => !named.has(id));
    if (remove.length > 0) {
        await MentionRepository.removeForPage(db, sys, page.id, remove);
        await logEvent(db, sys, {
            action: 'PAGE_MENTIONS_REMOVED',
            entityType: 'Page',
            entityId: page.id,
            details: `Removed the mention of ${people(remove.length)} from the page ${page.title}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'Mention', operation: 'deleted', summary: 'page' },
            metadata: { mentionedUserIds: remove },
        });
    }

    const byAuthor = new Map<string, Set<string>>();
    for (const { userId, authorUserId } of input.added) {
        if (!named.has(userId) || recorded.has(userId)) continue;
        let set = byAuthor.get(authorUserId);
        if (!set) byAuthor.set(authorUserId, (set = new Set()));
        set.add(userId);
    }
    const taken = new Set<string>();
    const notices: PageMentionNotice[] = [];
    for (const [authorUserId, candidates] of [...byAuthor].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        const author = authors.get(authorUserId);
        // guardrail-allow: n+1 — one check per author of this store (the people who typed since the last one).
        if (!author || !(await authorMayRecord(db, author, page.id))) continue;
        const fresh = [...candidates].filter((id) => !taken.has(id));
        if (fresh.length === 0) continue;
        // Read FOR KEY SHARE before the rows that name them (Hardening H2, issue #109).
        // guardrail-allow: n+1 — per author, as above.
        const present = await MembershipRepository.lockActiveUserIds(db, author, fresh);
        // guardrail-allow: n+1 — per author, as above.
        const allowed = present.size > 0 ? [...(await pageMentionableAmong(db, author, page.projectId, [...present]))].sort() : [];
        if (allowed.length === 0) continue;
        for (const id of allowed) taken.add(id);
        await MentionRepository.addForPage(db, author, page.id, allowed);
        await logEvent(db, author, {
            action: 'PAGE_MENTIONED',
            entityType: 'Page',
            entityId: page.id,
            details: `Mentioned ${people(allowed.length)} on the page ${page.title}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'Mention', operation: 'created', summary: 'page' },
            metadata: { mentionedUserIds: allowed },
        });
        // A mention makes the person a watcher (decision 364); the author is never notified of their own.
        const notify = allowed.filter((id) => id !== author.userId);
        const watching = await PageWatcherRepository.addMany(db, author, page.id, notify);
        for (const userId of watching) {
            await logEvent(db, author, {
                action: 'PAGE_WATCHER_ADDED',
                entityType: 'Page',
                entityId: page.id,
                details: `Watching the page ${page.title} (mentioned)`,
                detailsJson: {
                    category: 'relationship',
                    operation: 'linked',
                    sourceEntity: 'Page',
                    sourceId: page.id,
                    targetEntity: 'TenantMembership',
                    targetId: userId,
                    relation: 'watcher',
                },
                metadata: { watcherUserId: userId, self: false, reason: 'mentioned' },
            });
        }
        if (notify.length > 0) notices.push({ author, userIds: notify });
    }
    return notices;
}

/**
 * The bells and immediate emails for one author's new mentions, after the
 * store committed. Never throws: a failed bell is logged, the store stands.
 */
export async function emitPageMentionBells(page: PageRef, notice: PageMentionNotice): Promise<void> {
    const ctx = notice.author;
    const recipients = [...new Set(notice.userIds)].filter((id) => id !== ctx.userId);
    if (recipients.length === 0 || !ctx.tenantSlug) return;
    const tenantSlug = ctx.tenantSlug;
    try {
        await runInTenantContext(ctx, async (db) => {
            const contacts = await MembershipRepository.contactsOf(db, [...recipients, ctx.userId]);
            const byId = new Map(contacts.map((c) => [c.id, c]));
            const mentionedByName = byId.get(ctx.userId)?.name ?? undefined;
            const linkPath = tenantPagePath(tenantSlug, page.id);
            await createPageMentionNotifications(db, recipients, {
                tenantId: ctx.tenantId,
                pageId: page.id,
                pageTitle: page.title,
                linkUrl: linkPath,
                mentionedByName,
            });
            const deliveries = await memberDeliveries(db, ctx.tenantId, 'PAGE_MENTIONED', recipients);
            for (const userId of recipients) {
                if (deliveries.get(userId)?.email !== 'IMMEDIATE') continue;
                const recipient = byId.get(userId);
                if (!recipient?.email) continue;
                // An outbox row per person; `enqueueEmail` is a write.
                await enqueueEmail(db, {
                    tenantId: ctx.tenantId,
                    type: 'PAGE_MENTIONED',
                    toEmail: recipient.email,
                    entityId: `page:${page.id}`,
                    requestId: ctx.requestId,
                    payload: { recipientName: recipient.name || recipient.email, mentionedByName, pageTitle: page.title, linkPath },
                });
            }
        });
    } catch (err) {
        logger.error('page mention bells failed', { component: 'notifications', pageId: page.id, error: err instanceof Error ? err.message : String(err) });
    }
}
