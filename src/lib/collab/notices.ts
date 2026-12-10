/**
 * Change notices: the content-free hints the app publishes after a commit
 * (sub-phase 4.1b's `access` and `page`; sub-phase 4.3a's every other kind;
 * ADR 0005 §4 and its amendments for 4.1 and 4.3; ADR 0015 §9; owner
 * decisions 360, 427 and 428).
 *
 *   { kind: 'access'; userId }                              this person's access changed
 *   { kind: 'page'; op: 'delete'|'move'|'scope'; pageId }   this page went, moved, or its tree changed
 *   { kind: 'page'; op: 'comments'; pageId }                 this page's comments changed (decision 487)
 *   { kind: 'page'; op: 'attachments'; pageId }              this page's files changed (4.4c)
 *   { kind: 'workItem'; op: 'upsert'|'delete'; id; projectId; fromProjectId?; version }
 *   { kind: 'workItemOrder'; id; projectId }                its `sortKey` moved (outside the version)
 *   { kind: 'workItemPart'; id; projectId; part }           a sub-resource changed (no version moves)
 *   { kind: 'resync'; projectId }                           many items of the project changed
 *   { kind: 'project'; op; id; version }
 *   { kind: 'cycle'; op; id }                               (cycles carry no version column)
 *   { kind: 'milestone'; op; id; projectId }                (milestones carry no version column)
 *   { kind: 'savedView'; op; id; userId? }                  userId: a personal view's owner
 *   { kind: 'notification'; userId }                        the person's bell changed (decision 426)
 *   { kind: 'pageTree'; projectId? }                        a page tree changed (none: the workspace's)
 *
 * A notice names what changed and nothing else: no title, name or value
 * passes `ChangeNoticeSchema`, which is strict, so a notice can never carry
 * what the API's authorisation or encryption would protect. It is a HINT:
 * the collaboration server re-reads the database for the connections it
 * names and the change-notice stream's clients re-read through the normal
 * authorised API; a lost notice is caught by the token refresh, the
 * stream's 60-second re-check or a revalidation (ADR 0005 §4).
 *
 * One channel per workspace (`noticeChannel`), Redis pub/sub, at most once.
 * `publishChangeNotices` is the ONE publish function. Writers do not call it:
 * they record notices into the transaction's collector (`src/lib/live/
 * collector.ts`, decision 427), which publishes after the commit; a
 * rolled-back write never notifies. It never throws, because the write it
 * follows has already committed.
 *
 * The schema is client-safe and lives in `src/lib/live/notice-schema.ts`
 * (the browser parses the stream with it); this module is server-only.
 * Written fresh for Islestone.
 */
import { ChangeNoticeSchema, NoticeId, type ChangeNotice, type PageNoticeOp } from '@/lib/live/notice-schema';
import { getRedis } from '@/lib/redis';
import { logger } from '@/lib/observability/logger';

export {
    CHANGE_NOTICE_KINDS,
    ChangeNoticeSchema,
    NOTICE_MAX_LENGTH,
    WORK_ITEM_PARTS,
    parseChangeNotice,
    type ChangeNotice,
    type ChangeNoticeKind,
    type WorkItemPart,
} from '@/lib/live/notice-schema';

const CHANNEL_PREFIX = 'islestone:notices:';
/** The pattern the collaboration server subscribes to: every workspace's channel. */
export const NOTICE_CHANNEL_PATTERN = `${CHANNEL_PREFIX}*`;

/** A workspace's channel. */
export function noticeChannel(tenantId: string): string {
    if (!NoticeId.safeParse(tenantId).success) throw new Error('noticeChannel: not a workspace id');
    return `${CHANNEL_PREFIX}${tenantId}`;
}

/** The workspace a channel names, or `null`. */
export function tenantOfChannel(channel: string): string | null {
    if (!channel.startsWith(CHANNEL_PREFIX)) return null;
    const tenantId = channel.slice(CHANNEL_PREFIX.length);
    return NoticeId.safeParse(tenantId).success ? tenantId : null;
}

/** At most this many notices per call; a larger change is caught by the refresh and the revalidations. */
export const NOTICE_BATCH_MAX = 2_000;

/**
 * Publish notices on the workspace's channel, after the commit. Every notice
 * is checked against the strict schema first; a notice that does not parse
 * is a programming error and throws before anything is sent. A Redis failure
 * is logged and swallowed.
 */
export async function publishChangeNotices(tenantId: string, notices: readonly ChangeNotice[]): Promise<boolean> {
    if (notices.length === 0) return true;
    const channel = noticeChannel(tenantId);
    const messages = notices.slice(0, NOTICE_BATCH_MAX).map((n) => JSON.stringify(ChangeNoticeSchema.parse(n)));
    const redis = getRedis();
    if (!redis) return false;
    try {
        const pipeline = redis.pipeline();
        for (const message of messages) pipeline.publish(channel, message);
        await pipeline.exec();
    } catch (err) {
        logger.warn('change notices not published; the token refresh closes what they would have', {
            component: 'change-notices',
            count: messages.length,
            error: err instanceof Error ? err.message : String(err),
        });
        return false;
    }
    return true;
}

/** `publishChangeNotices` for one notice kind over several people. */
export function accessNotices(userIds: readonly string[]): ChangeNotice[] {
    return [...new Set(userIds)].map((userId) => ({ kind: 'access' as const, userId }));
}

/** `publishChangeNotices` for one page operation over several pages. */
export function pageNotices(op: PageNoticeOp, pageIds: readonly string[]): ChangeNotice[] {
    return [...new Set(pageIds)].map((pageId) => ({ kind: 'page' as const, op, pageId }));
}

/**
 * `access` notices for people whose SIGN-IN SESSIONS were revoked: a session
 * is the person's, not a workspace's, so the notice goes to every workspace
 * they are an ACTIVE member of (at most `NOTICE_BATCH_MAX` memberships; the
 * token refresh covers the rest). After the commit; never throws.
 */
export async function publishSessionRevocations(userIds: readonly string[]): Promise<void> {
    const people = [...new Set(userIds)].slice(0, NOTICE_BATCH_MAX);
    if (people.length === 0) return;
    try {
        const { prisma } = await import('@/lib/prisma');
        const memberships = await prisma.tenantMembership.findMany({
            where: { userId: { in: people }, status: 'ACTIVE' },
            select: { tenantId: true, userId: true },
            take: NOTICE_BATCH_MAX,
        });
        const byTenant = new Map<string, string[]>();
        for (const m of memberships) byTenant.set(m.tenantId, [...(byTenant.get(m.tenantId) ?? []), m.userId]);
        await Promise.all([...byTenant].map(([tenantId, ids]) => publishChangeNotices(tenantId, accessNotices(ids))));
    } catch (err) {
        logger.warn('session revocation notices not published; the token refresh closes what they would have', {
            component: 'change-notices',
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
