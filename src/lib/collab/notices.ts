/**
 * Change notices: the content-free hints the app publishes after a commit
 * that takes access away (sub-phase 4.1b; ADR 0005 §4 and its amendment for
 * 4.1; ADR 0015 §9; owner decision 360).
 *
 *   { kind: 'access'; userId }                          this person's access changed
 *   { kind: 'page'; op: 'delete'|'move'|'scope'; pageId } this page went, moved, or its tree changed
 *
 * A notice names what changed and nothing else: no title, name or value
 * passes `ChangeNoticeSchema`, which is strict, so a notice can never carry
 * what the API's authorisation or encryption would protect. It is a HINT:
 * the collaboration server re-reads the database for the connections it
 * names (`reauthorizeCollaboration`) and closes or downgrades them; a lost
 * notice is caught by the token refresh within a minute (ADR 0005 §6.2).
 *
 * One channel per workspace (`noticeChannel`), Redis pub/sub, at most once.
 * `publishChangeNotices` is the ONE publish function (4.3 builds its other
 * notice kinds and the SSE stream on it): called after the transaction
 * commits, never inside it, so a rolled-back write never notifies; it never
 * throws, because the write it follows has already committed.
 *
 * Server-only. Written fresh for Islestone.
 */
import { z } from 'zod';

import { getRedis } from '@/lib/redis';
import { logger } from '@/lib/observability/logger';

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const ChangeNoticeSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('access'), userId: Id }).strict(),
    z.object({ kind: z.literal('page'), op: z.enum(['delete', 'move', 'scope']), pageId: Id }).strict(),
]);
export type ChangeNotice = z.infer<typeof ChangeNoticeSchema>;

const CHANNEL_PREFIX = 'islestone:notices:';
/** The pattern the collaboration server subscribes to: every workspace's channel. */
export const NOTICE_CHANNEL_PATTERN = `${CHANNEL_PREFIX}*`;

/** A workspace's channel. */
export function noticeChannel(tenantId: string): string {
    if (!Id.safeParse(tenantId).success) throw new Error('noticeChannel: not a workspace id');
    return `${CHANNEL_PREFIX}${tenantId}`;
}

/** The workspace a channel names, or `null`. */
export function tenantOfChannel(channel: string): string | null {
    if (!channel.startsWith(CHANNEL_PREFIX)) return null;
    const tenantId = channel.slice(CHANNEL_PREFIX.length);
    return Id.safeParse(tenantId).success ? tenantId : null;
}

/** Parse one message off a channel; anything that is not exactly a notice is `null`. */
export function parseChangeNotice(message: string): ChangeNotice | null {
    if (message.length > 512) return null;
    try {
        const parsed = ChangeNoticeSchema.safeParse(JSON.parse(message));
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

/** At most this many notices per call; a larger change is caught by the token refresh. */
export const NOTICE_BATCH_MAX = 2_000;

/**
 * Publish notices on the workspace's channel, after the commit. Every notice
 * is checked against the strict schema first; a notice that does not parse
 * is a programming error and throws before anything is sent. A Redis failure
 * is logged and swallowed.
 */
export async function publishChangeNotices(tenantId: string, notices: readonly ChangeNotice[]): Promise<void> {
    if (notices.length === 0) return;
    const channel = noticeChannel(tenantId);
    const messages = notices.slice(0, NOTICE_BATCH_MAX).map((n) => JSON.stringify(ChangeNoticeSchema.parse(n)));
    const redis = getRedis();
    if (!redis) return;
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
    }
}

/** `publishChangeNotices` for one notice kind over several people. */
export function accessNotices(userIds: readonly string[]): ChangeNotice[] {
    return [...new Set(userIds)].map((userId) => ({ kind: 'access' as const, userId }));
}

/** `publishChangeNotices` for one page operation over several pages. */
export function pageNotices(op: 'delete' | 'move' | 'scope', pageIds: readonly string[]): ChangeNotice[] {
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
