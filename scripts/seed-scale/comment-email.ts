/**
 * The scale seed's comment by email (sub-phase 5.4d; owner decision 758;
 * docs/porting/maps/5.4.md, "Performance"), so the webhook's address read,
 * the throttles' counts, the sweep's and the purge's reads meet real volume:
 *
 *   - Comment addresses: ten per live item, each for a different member who
 *     may comment (the workspace's writers), so a 10k workspace holds
 *     100,000 (the map's volume). Each row's token is derived from its id
 *     as the app derives it (`commentTokenFor`), under the seed's own
 *     key, and stored as its SHA-256, so the webhook resolves a seeded
 *     address. The email that last carried each one was sent over the last
 *     120 days, so it expires 90 days after that: about a quarter have
 *     expired, which the purge's page finds.
 *   - Received replies: three per live item (30,000 per 10k workspace),
 *     each through one of those addresses, received over the last 31 days,
 *     so the purge's 30-day page finds its full page. 85 % PROCESSED (naming
 *     one of the workspace's live item comments and a unique message hash),
 *     12 % DROPPED with a code, 2 % FAILED and 1 % PENDING (older than the
 *     sweep's fifteen minutes: lost jobs the sweep queues again).
 *   - The last 24 hours hold only `SEED_REPLIES_LAST_DAY` replies, below the
 *     workspace's daily throttle (300), so a delivery today is not refused;
 *     the older days carry more than today's cap allows on purpose, to size
 *     the index walks at the map's volume.
 *
 * Written as the database superuser in bulk, as the bulk half writes items:
 * no audit entry. The file is named for what it seeds; the map's `chat.ts`
 * is 5.4a's (Slack).
 *
 * Written fresh for Islestone.
 */
import { createHash } from 'node:crypto';

import type { Prisma, PrismaClient } from '@prisma/client';

import { commentTokenFor, commentTokenHash } from '../../src/lib/comment-email/token';

import { stream } from './random';
import type { SeedEnv, SeedWorkspace } from './workspace';
import { DAY_MS } from './workspace';

export const COMMENT_EMAIL_SEED = {
    /** Comment addresses per live item, each a different member's. */
    addressesPerItem: 10,
    /** Received replies per live item. */
    repliesPerItem: 3,
    /** Replies are received over this many days back from the run. */
    replyDays: 31,
    /** The emails that carried the addresses were sent over this many days back. */
    addressDays: 120,
    /** An address expires this many days after its last email (`COMMENT_ADDRESS_LIFETIME_DAYS`). */
    lifetimeDays: 90,
    processed: 0.85,
    dropped: 0.12,
    failed: 0.02,
    // The rest (1 %) PENDING.
} as const;

/** Replies received in the last 24 hours, below the workspace's daily throttle (300). */
export const SEED_REPLIES_LAST_DAY = 60;

const DROPPED_CODES = ['THROTTLED', 'SENDER_MISMATCH', 'AUTO_REPLY', 'NO_CONTENT', 'SENDER_UNVERIFIED', 'DUPLICATE'] as const;
const BATCH = 5_000;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export interface CommentEmailSeedCounts {
    addresses: number;
    replies: number;
}

/** The comment addresses and received replies of one workspace. */
export async function seedCommentEmail(env: SeedEnv, bulk: PrismaClient, ws: SeedWorkspace): Promise<CommentEmailSeedCounts> {
    const rng = stream(env.seed, `${ws.slug}:comment-email`);
    const now = Date.now();
    const items = await bulk.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "WorkItem" WHERE "tenantId" = ${ws.tenantId} AND "deletedAt" IS NULL ORDER BY "id"`;
    // The comments a posted reply names (a plain pointer: any live item comment of the workspace).
    const comments = await bulk.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Comment" WHERE "tenantId" = ${ws.tenantId} AND "workItemId" IS NOT NULL AND "deletedAt" IS NULL ORDER BY "id" LIMIT 50000`;
    if (comments.length === 0) throw new Error(`seed-scale: ${ws.slug} has no live comments to name`);
    const writers = ws.writers.map((m) => m.userId);
    const perItem = Math.min(COMMENT_EMAIL_SEED.addressesPerItem, writers.length);
    // The heavy member (the first member) holds an address on every tenth item, so the harness's caller has many.
    const heavy = ws.members[0]!.userId;

    let addressRows: Prisma.EmailCommentAddressCreateManyInput[] = [];
    let replyRows: Prisma.InboundCommentEmailCreateManyInput[] = [];
    let addresses = 0;
    let replies = 0;
    let lastDay = 0;
    const flush = async (force: boolean) => {
        if (addressRows.length >= BATCH || (force && addressRows.length > 0)) {
            await bulk.emailCommentAddress.createMany({ data: addressRows });
            addresses += addressRows.length;
            addressRows = [];
        }
        // Replies name their addresses: written after them.
        if (addressRows.length === 0 && (replyRows.length >= BATCH || (force && replyRows.length > 0))) {
            await bulk.inboundCommentEmail.createMany({ data: replyRows });
            replies += replyRows.length;
            replyRows = [];
        }
    };

    const replyShare = COMMENT_EMAIL_SEED.repliesPerItem / perItem;
    for (const [n, item] of items.entries()) {
        const picked = rng.sample(writers, perItem);
        if (n % 10 === 0 && !picked.includes(heavy)) picked[0] = heavy;
        for (const userId of picked) {
            const id = rng.id();
            const lastEmail = now - Math.floor(rng.next() * COMMENT_EMAIL_SEED.addressDays * DAY_MS);
            const createdAt = new Date(lastEmail - rng.int(0, 60) * DAY_MS);
            addressRows.push({
                id,
                tenantId: ws.tenantId,
                userId,
                workItemId: item.id,
                tokenHash: commentTokenHash(commentTokenFor(id)),
                createdAt,
                expiresAt: new Date(lastEmail + COMMENT_EMAIL_SEED.lifetimeDays * DAY_MS),
                lastUsedAt: null,
            });
            if (!rng.chance(replyShare)) continue;
            // The last day is capped below the workspace's throttle; the rest spread over the older days.
            let age = 1 + rng.next() * (COMMENT_EMAIL_SEED.replyDays - 1);
            if (lastDay < SEED_REPLIES_LAST_DAY && rng.chance(0.002)) {
                age = rng.next();
                lastDay++;
            }
            const receivedAt = new Date(now - Math.floor(age * DAY_MS));
            const settledAt = new Date(receivedAt.getTime() + 60_000);
            const roll = rng.next();
            const replyId = rng.id();
            const base = { id: replyId, tenantId: ws.tenantId, addressId: id, userId, workItemId: item.id, svixId: `msg_seed_${replyId}`, emailId: `seed_${replyId}`, receivedAt };
            if (roll < COMMENT_EMAIL_SEED.processed) {
                replyRows.push({ ...base, status: 'PROCESSED', senderCheck: 'VERIFIED', commentId: rng.pick(comments).id, sourceDedupeHash: sha256(`seed-message-${replyId}`), attempts: 1, settledAt });
            } else if (roll < COMMENT_EMAIL_SEED.processed + COMMENT_EMAIL_SEED.dropped) {
                replyRows.push({ ...base, status: 'DROPPED', outcomeCode: rng.pick(DROPPED_CODES), attempts: 1, settledAt });
            } else if (roll < COMMENT_EMAIL_SEED.processed + COMMENT_EMAIL_SEED.dropped + COMMENT_EMAIL_SEED.failed) {
                replyRows.push({ ...base, status: 'FAILED', outcomeCode: 'FETCH_FAILED', attempts: 5, settledAt });
            } else {
                replyRows.push({ ...base, status: 'PENDING', attempts: rng.int(0, 1) });
            }
        }
        await flush(false);
    }
    await flush(true);
    env.log(`${ws.slug}: ${addresses} comment addresses, ${replies} received replies`);
    return { addresses, replies };
}

/** What a workspace's comment by email must hold after the seed (checked on every run, `verify.ts`). */
export function commentEmailExpectations(liveItems: number, writers: number) {
    const perItem = Math.min(COMMENT_EMAIL_SEED.addressesPerItem, writers);
    return { addresses: liveItems * perItem, repliesAbout: liveItems * COMMENT_EMAIL_SEED.repliesPerItem };
}
