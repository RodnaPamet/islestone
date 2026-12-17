/**
 * Comment by email (sub-phase 5.4d; docs/porting/maps/5.4.md, "Comment by
 * email"; owner decisions 714 to 717; the map's rules 7, 11, 13 to 15, 33
 * and 34).
 *
 * Out: the emails about a comment (`emitCommentNotices`, the new opt-in
 * `WORK_ITEM_COMMENTED`; and through `emitMentionBells` the mention email of
 * a comment) carry the comment's text and a Reply-To of the recipient's
 * comment address for the item, minted here (`commentReplyAddressesInTx`),
 * while the deployment opens comment by email (`EMAIL_COMMENTS`).
 *
 * In, two halves, as 2.6c's inbound email (decision 122):
 *
 * 1. `receiveCommentEmailEvent`: the webhook, after its route verified the
 *    Svix signature and `receiveInboundEmailEvent` found a comment address
 *    among the recipients. The token's hash resolves the address under
 *    `runWithoutRls({ reason: 'webhook-ingest' })`, the surface's one
 *    pre-tenant read; an unknown or expired address stores nothing. Then in
 *    the workspace's context as its system user, under the address's lock
 *    and the workspace's: a repeat (`svix-id`, `email_id`) is a no-op, the
 *    throttles (30 an hour per address, 300 a day per workspace) record a
 *    DROPPED row, anything else a PENDING row and `comment-email-fetch`.
 *    Nothing is fetched inline.
 * 2. `processCommentEmail`: the job. It claims the row under a lease, reads
 *    the message with 2.6c's modules, and posts the text above the quoted
 *    history as the member's comment only when every check of decision 715
 *    holds: the `From` is the addressee's own sign-in address (its lookup
 *    hash; a look-alike character refused), the sender check is VERIFIED,
 *    it is not an auto-reply or a bounce, the member is ACTIVE, holds
 *    `work_items.comment` and sees the item, and the item is live in an
 *    unarchived project. The comment goes through `addComment` as the member
 *    re-resolved (`resolveMemberContext`; `via: 'email'`), as a plain string
 *    (decisions 370, 372 and 374), so its mentions, watchers, bells, change
 *    notice and automation event follow as for any comment; the row is
 *    settled in the comment's own transaction, and one message becomes one
 *    comment. Anything else settles the row DROPPED with its code and, when
 *    the `From` was the member's own address, one in-app
 *    `EMAIL_COMMENT_NOT_POSTED` bell: never the text, never an email answer.
 *    Attachments are dropped and counted (decision 716).
 *
 * The sweep re-queues pending replies whose job was lost; the purge removes
 * replies after 30 days and expired addresses, counts only.
 *
 * Logs and audit entries carry ids, codes and counts; never an address, a
 * subject or text. Written fresh for Islestone.
 */
import type { IntakeSenderCheck } from '@prisma/client';

import { buildTenantSystemJobContext, resolveMemberContext } from '../context-system';
import { logEvent } from '../events/audit';
import { enqueue } from '../jobs/queue';
import { createCommentedNotifications, createCommentNotPostedNotification, type CommentNotPostedReason } from '../notifications/comment-email';
import { enqueueEmail } from '../notifications/enqueue';
import { memberDeliveries } from '../notifications/settings';
import { CommentEmailRepository, type CommentEmailOutcome, type InboundCommentRow } from '../repositories/CommentEmailRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { WorkItemRepository, WorkItemWatcherRepository } from '../repositories/WorkItemRepository';
import { formatKey } from '../domain/work-item-key';
import { mentionIdsOf } from '../domain/mention';
import type { RequestContext } from '../types';
import { mentionableAmong } from './mention';
import { inIntakeWriteQueue } from './intake-write-queue';
import { commentEmailText, type CommentEmailText } from '@/lib/comment-email/comment-text';
import { isEmailCommentsOpen } from '@/lib/comment-email/switch';
import { commentTokenFor, commentTokenHash, mintCommentAddressId } from '@/lib/comment-email/token';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { AppError } from '@/lib/errors/types';
import { permissionsForMembership } from '@/lib/permissions';
import { commentAddress, hasAsciiLookalike } from '@/lib/intake/email/address';
import type { InboundContent } from '@/lib/intake/email/content';
import { readInboundContent } from '@/lib/intake/email/read-content';
import { ResendTerminalError } from '@/lib/intake/email/resend-api';
import { intakeEmailDomain } from '@/lib/intake/email/switch';
import { logger } from '@/lib/observability/logger';
import type { ItemTextDocument } from '@/lib/pages/item-text';
import { hashForLookup } from '@/lib/security/encryption';
import { tenantWorkItemPath } from '@/lib/work-item-paths';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** An address lives this long after the last email that carried it (rule 33). */
export const COMMENT_ADDRESS_LIFETIME_DAYS = 90;
/** Received replies are kept this long (the map's model). */
export const COMMENT_EMAIL_RETENTION_DAYS = 30;
/** Per address an hour; per workspace a day (the map's "Receiving"). */
export const COMMENT_EMAIL_THROTTLE = { addressPerHour: 30, workspacePerDay: 300 } as const;
/** The fetch job's attempts before a reply is settled FAILED (as `intake-email-fetch`). */
export const COMMENT_EMAIL_MAX_ATTEMPTS = 5;
/** How long one attempt holds a reply. */
export const COMMENT_EMAIL_LEASE_MS = 10 * 60 * 1000;
/** A pending reply older than this with no live lease is re-queued by the sweep. */
export const COMMENT_EMAIL_STALE_MS = 15 * 60 * 1000;

// ─── Out: the reply addresses and the comment emails ─────────────────────

/**
 * Each person's comment address for one item, made or reused in the
 * caller's transaction, as `Map<userId, address>`; empty while comment by
 * email is closed. The item is read `FOR KEY SHARE` and then the people
 * `FOR KEY SHARE` (`lockActiveUserIds`), a member's removal's order (its
 * items, then the membership): a person removed in flight is skipped, never
 * met by the row's cascading key (Hardening H2, issue #109). An expired
 * address is replaced, so it gets a new token; a live one is kept and its
 * expiry moved 90 days on. Six statements whatever the number of people.
 */
export async function commentReplyAddressesInTx(
    db: PrismaTx,
    ctx: RequestContext,
    workItemId: string,
    userIds: readonly string[],
    now: Date = new Date(),
): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!isEmailCommentsOpen() || userIds.length === 0) return out;
    await WorkItemRepository.lockParentForKeyShare(db, ctx, workItemId);
    const present = [...(await MembershipRepository.lockActiveUserIds(db, ctx, userIds))];
    if (present.length === 0) return out;
    const expiresAt = new Date(now.getTime() + COMMENT_ADDRESS_LIFETIME_DAYS * DAY);
    await CommentEmailRepository.removeExpiredAddresses(db, ctx, workItemId, present, now);
    await CommentEmailRepository.insertAddresses(
        db,
        ctx,
        present.map((userId) => {
            const id = mintCommentAddressId();
            return { id, userId, workItemId, tokenHash: commentTokenHash(commentTokenFor(id)), expiresAt };
        }),
    );
    const rows = await CommentEmailRepository.addressesOf(db, ctx, workItemId, present);
    await CommentEmailRepository.extendAddresses(db, ctx, rows.map((r) => r.id), expiresAt);
    const domain = intakeEmailDomain();
    for (const r of rows) out.set(r.userId, commentAddress(commentTokenFor(r.id), domain));
    return out;
}

/** The names a comment's mention nodes resolve to: the workspace's ACTIVE members only, anyone else "someone". */
async function mentionNamesInTx(db: PrismaTx, ctx: RequestContext, doc: ItemTextDocument): Promise<Map<string, string>> {
    const ids = mentionIdsOf(doc);
    if (ids.length === 0) return new Map();
    const members = (await MembershipRepository.activeMembershipsWithRoles(db, ctx, ids)).map((m) => m.userId);
    const contacts = await MembershipRepository.contactsOf(db, members);
    return new Map(contacts.map((c) => [c.id, c.name || c.email || '']).filter(([, n]) => n !== '') as Array<[string, string]>);
}

/** The comment's text for an email, or none while comment by email is closed. */
export async function commentTextForEmailInTx(db: PrismaTx, ctx: RequestContext, doc: ItemTextDocument | undefined): Promise<CommentEmailText | undefined> {
    if (!doc || !isEmailCommentsOpen()) return undefined;
    const names = await mentionNamesInTx(db, ctx, doc);
    return commentEmailText(doc, (id) => names.get(id) ?? null);
}

/**
 * The comment's own notices to the item's watchers (decision 714), after the
 * commit: ACTIVE watchers who may read the item, never the author, never the
 * people the same write mentioned (they hear the mention). The
 * `WORK_ITEM_COMMENTED` bell rings those who turned it on (off by default);
 * its email goes to those whose preference is IMMEDIATE (off by default),
 * with the comment's text and, for a person who may comment, their reply
 * address. Answers the people the bell type rang, whom the watcher fan-out
 * then leaves out. Never throws: a failure is logged and nobody is skipped.
 */
export async function emitCommentNotices(
    ctx: RequestContext,
    item: { id: string; title: string; key: string; projectId: string },
    comment: { id: string; document: ItemTextDocument },
    mentioned: readonly string[],
): Promise<string[]> {
    if (!ctx.tenantSlug) return [];
    const tenantSlug = ctx.tenantSlug;
    try {
        return await runInTenantContext(ctx, async (db) => {
            const skip = new Set([ctx.userId, ...mentioned]);
            const watcherIds = (await WorkItemWatcherRepository.listByWorkItemIds(db, ctx, [item.id])).map((w) => w.userId).filter((id) => !skip.has(id));
            if (watcherIds.length === 0) return [];
            const readers = [...(await mentionableAmong(db, ctx, item.projectId, watcherIds))];
            if (readers.length === 0) return [];
            const contacts = await MembershipRepository.contactsOf(db, [...readers, ctx.userId]);
            const byId = new Map(contacts.map((c) => [c.id, c]));
            const commentedByName = byId.get(ctx.userId)?.name ?? undefined;
            const linkPath = tenantWorkItemPath(tenantSlug, item.id);
            const { rung } = await createCommentedNotifications(db, readers, {
                tenantId: ctx.tenantId,
                workItemId: item.id,
                workItemKey: item.key,
                workItemTitle: item.title,
                linkUrl: linkPath,
                commentId: comment.id,
                commentedByName,
            });
            const deliveries = await memberDeliveries(db, ctx.tenantId, 'WORK_ITEM_COMMENTED', readers);
            const mailed = readers.filter((id) => deliveries.get(id)?.email === 'IMMEDIATE' && byId.get(id)?.email);
            if (mailed.length > 0) {
                const text = await commentTextForEmailInTx(db, ctx, comment.document);
                const addresses = await commentReplyAddressesInTx(db, ctx, item.id, await commentersAmong(db, ctx, mailed));
                for (const userId of mailed) {
                    const recipient = byId.get(userId)!;
                    const replyTo = addresses.get(userId);
                    // guardrail-allow: n+1 — one outbox row per person mailed, bounded by the item's watchers.
                    await enqueueEmail(db, {
                        tenantId: ctx.tenantId,
                        type: 'WORK_ITEM_COMMENTED',
                        toEmail: recipient.email!,
                        entityId: `${item.id}:${comment.id}`,
                        requestId: ctx.requestId,
                        ...(replyTo ? { replyTo } : {}),
                        payload: {
                            recipientName: recipient.name || recipient.email!,
                            commentedByName,
                            workItemTitle: item.title,
                            workItemKey: item.key,
                            linkPath,
                            ...(text ? { comment: text } : {}),
                            replyable: replyTo !== undefined,
                        },
                    });
                }
            }
            return [...rung];
        });
    } catch (err) {
        logger.warn('failed to send the comment notices', {
            component: 'notifications',
            workItemId: item.id,
            error: err instanceof Error ? err.message : String(err),
        });
        return [];
    }
}

/** The people among `userIds` who may comment on work items: only they get a reply address. */
export async function commentersAmong(db: PrismaTx, ctx: RequestContext, userIds: readonly string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    const memberships = await MembershipRepository.activeMembershipsWithRoles(db, ctx, userIds);
    return memberships.filter((m) => permissionsForMembership(m).work_items.comment).map((m) => m.userId);
}

// ─── In: the webhook ──────────────────────────────────────────────────────

export type CommentEmailReceiveOutcome = 'UNKNOWN_ADDRESS' | 'DUPLICATE' | 'REQUEUED' | 'THROTTLED' | 'THROTTLED_WORKSPACE' | 'QUEUED';

interface ResolvedCommentAddress {
    id: string;
    tenantId: string;
    tenantSlug: string;
    userId: string;
    workItemId: string;
}

/** The live comment address a token names, or null (one indexed read). */
async function resolveCommentAddress(token: string, now: Date): Promise<ResolvedCommentAddress | null> {
    const row = await runWithoutRls({ reason: 'webhook-ingest' }, (db) =>
        db.emailCommentAddress.findUnique({
            where: { tokenHash: commentTokenHash(token) },
            select: { id: true, tenantId: true, userId: true, workItemId: true, expiresAt: true, tenant: { select: { slug: true, deletedAt: true } } },
        }),
    );
    if (!row || row.expiresAt <= now || row.tenant.deletedAt) return null;
    return { id: row.id, tenantId: row.tenantId, tenantSlug: row.tenant.slug, userId: row.userId, workItemId: row.workItemId };
}

function isUniqueViolation(err: unknown): boolean {
    return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

/** The fetch job's id: one per reply and attempt, so a lost job can be queued again. */
export function commentEmailJobId(inboundId: string, attempts: number): string {
    return `comment-email-${inboundId}-${attempts}`;
}

/**
 * Take one verified webhook delivery addressed to a comment address. The
 * answer to the provider is the same 200 whatever the outcome.
 */
export async function receiveCommentEmailEvent(input: { svixId: string; emailId: string; token: string }): Promise<CommentEmailReceiveOutcome> {
    const now = new Date();
    const address = await resolveCommentAddress(input.token, now);
    if (!address) return 'UNKNOWN_ADDRESS';
    const ctx = await buildTenantSystemJobContext({ tenantId: address.tenantId, tenantSlug: address.tenantSlug, job: 'comment-email-webhook' });
    let result: { outcome: CommentEmailReceiveOutcome; enqueue: { id: string; attempts: number } | null };
    try {
        // One workspace's replies take their turn in this process, then under
        // the address's lock and the workspace's: the repeat check and the
        // throttles count one reply after another, and a waiter holds no
        // connection (decision 174's pattern, `intake-write-queue.ts`).
        result = await inIntakeWriteQueue(`comment-email:${address.tenantId}`, () =>
            runInTenantContext(ctx, async (db) => {
                if (!(await CommentEmailRepository.lockAddress(db, ctx, address.id))) return { outcome: 'UNKNOWN_ADDRESS' as const, enqueue: null };
                await CommentEmailRepository.lockWorkspaceReplies(db, ctx);
                const seen = await CommentEmailRepository.findInbound(db, ctx, input.svixId, input.emailId);
                if (seen) return seen.status === 'PENDING' ? { outcome: 'REQUEUED' as const, enqueue: { id: seen.id, attempts: seen.attempts } } : { outcome: 'DUPLICATE' as const, enqueue: null };
                let dropped: Extract<CommentEmailOutcome, 'THROTTLED' | 'THROTTLED_WORKSPACE'> | null = null;
                if ((await CommentEmailRepository.countInboundSince(db, ctx, new Date(now.getTime() - HOUR), address.id)) >= COMMENT_EMAIL_THROTTLE.addressPerHour) {
                    dropped = 'THROTTLED';
                } else if ((await CommentEmailRepository.countInboundSince(db, ctx, new Date(now.getTime() - DAY))) >= COMMENT_EMAIL_THROTTLE.workspacePerDay) {
                    dropped = 'THROTTLED_WORKSPACE';
                }
                const row = await CommentEmailRepository.createInbound(db, ctx, {
                    addressId: address.id,
                    userId: address.userId,
                    workItemId: address.workItemId,
                    svixId: input.svixId,
                    emailId: input.emailId,
                    status: dropped ? 'DROPPED' : 'PENDING',
                    outcomeCode: dropped,
                });
                return { outcome: dropped ?? ('QUEUED' as const), enqueue: dropped ? null : { id: row.id, attempts: row.attempts } };
            }),
        );
    } catch (err) {
        // Two deliveries of one email racing: the other recorded it.
        if (isUniqueViolation(err)) return 'DUPLICATE';
        throw err;
    }
    if (result.enqueue) {
        // A failure here answers 500, so the provider retries; the retry finds
        // the pending row and queues it again.
        await enqueue('comment-email-fetch', { tenantId: address.tenantId, inboundId: result.enqueue.id }, { jobId: commentEmailJobId(result.enqueue.id, result.enqueue.attempts) });
    }
    return result.outcome;
}

// ─── In: the job ──────────────────────────────────────────────────────────

export type CommentEmailProcessOutcome = 'SKIPPED' | 'POSTED' | 'DROPPED' | 'FAILED';

/** The reasons that ring the member, from the codes that mean "your own reply, refused". */
const BELL_REASON: Partial<Record<CommentEmailOutcome, CommentNotPostedReason>> = {
    SENDER_UNVERIFIED: 'UNVERIFIED',
    NOT_ALLOWED: 'NOT_ALLOWED',
    ITEM_UNAVAILABLE: 'ITEM_UNAVAILABLE',
    NO_CONTENT: 'NO_CONTENT',
};

interface ItemFacts {
    id: string;
    title: string | null;
    key: string | null;
}

/** Settle a reply DROPPED or FAILED, and ring the member once when `ring` says the reply was their own. */
async function settle(
    ctx: RequestContext,
    row: InboundCommentRow,
    status: 'DROPPED' | 'FAILED',
    code: CommentEmailOutcome,
    extra: { senderCheck?: IntakeSenderCheck | null; attachmentsDropped?: number; ring?: ItemFacts | null } = {},
): Promise<CommentEmailProcessOutcome> {
    const reason = BELL_REASON[code];
    await runInTenantContext(ctx, async (db) => {
        const settled = await CommentEmailRepository.dropInbound(db, ctx, row.id, {
            status,
            outcomeCode: code,
            ...(extra.senderCheck !== undefined ? { senderCheck: extra.senderCheck } : {}),
            ...(extra.attachmentsDropped !== undefined ? { attachmentsDropped: extra.attachmentsDropped } : {}),
        });
        if (settled === 1 && reason && extra.ring && ctx.tenantSlug) {
            await createCommentNotPostedNotification(db, {
                tenantId: ctx.tenantId,
                userId: row.userId,
                inboundId: row.id,
                workItemId: extra.ring.id,
                workItemKey: extra.ring.key,
                workItemTitle: extra.ring.title,
                linkUrl: tenantWorkItemPath(ctx.tenantSlug, extra.ring.id),
                reason,
            });
        }
    });
    logger.info('comment email settled', { component: 'comment-email', inboundId: row.id, status, code });
    return status;
}

/** A failure that throws for the queue's backoff gives its lease back first, so the retry can claim the row. */
async function releaseLease(ctx: RequestContext, row: InboundCommentRow): Promise<void> {
    await runInTenantContext(ctx, (db) => db.inboundCommentEmail.updateMany({ where: { id: row.id, tenantId: ctx.tenantId, status: 'PENDING' }, data: { leaseUntil: null } }));
}

/** The `comment-email-fetch` job: read one reply and post it as the member's comment, or settle it with its code. */
export async function processCommentEmail(input: { tenantId: string; inboundId: string }): Promise<CommentEmailProcessOutcome> {
    const bare = await buildTenantSystemJobContext({ tenantId: input.tenantId, job: 'comment-email-fetch' });
    const tenantSlug = await runInTenantContext(bare, (db) => CommentEmailRepository.tenantSlugOf(db, bare));
    // The bell's link names the workspace (`tenantWorkItemPath`).
    const ctx: RequestContext = tenantSlug ? { ...bare, tenantSlug } : bare;
    const now = new Date();
    const row = await runInTenantContext(ctx, (db) => CommentEmailRepository.getInbound(db, ctx, input.inboundId));
    if (!row || row.status !== 'PENDING') return 'SKIPPED';
    const claimed = await runInTenantContext(ctx, (db) => CommentEmailRepository.claimInbound(db, ctx, row.id, row.attempts, now, new Date(now.getTime() + COMMENT_EMAIL_LEASE_MS)));
    if (claimed === 0) return 'SKIPPED';
    const attempt = row.attempts + 1;

    if (!isEmailCommentsOpen()) return settle(ctx, row, 'DROPPED', 'CLOSED');
    if (!row.addressId) return settle(ctx, row, 'DROPPED', 'ADDRESS_GONE');

    let content: InboundContent | null;
    try {
        content = await readInboundContent(row.emailId, { component: 'comment-email', inboundId: row.id });
    } catch (err) {
        if (err instanceof ResendTerminalError) return settle(ctx, row, 'FAILED', `FETCH_${err.code}`);
        if (attempt >= COMMENT_EMAIL_MAX_ATTEMPTS) return settle(ctx, row, 'FAILED', 'FETCH_FAILED');
        await releaseLease(ctx, row);
        throw err; // retried by the queue
    }
    if (!content) return settle(ctx, row, 'DROPPED', 'NO_CONTENT');
    const c = content;
    const dropped = c.attachmentCount;
    const base = { senderCheck: c.senderCheck, attachmentsDropped: dropped };
    // An auto-reply or a bounce is never a person's reply: dropped, never answered, never rung.
    if (c.automated) return settle(ctx, row, 'DROPPED', 'AUTO_REPLY', base);

    // The addressee's own sign-in address, by its lookup hash; a look-alike is no match.
    const addressee = await runInTenantContext(ctx, (db) => CommentEmailRepository.addresseeOf(db, ctx, row.userId));
    const fromMatches =
        c.fromAddress !== null && !hasAsciiLookalike(c.fromAddress) && addressee?.user.emailHash != null && addressee.user.emailHash === hashForLookup(c.fromAddress);
    if (!fromMatches) return settle(ctx, row, 'DROPPED', 'SENDER_MISMATCH', base);

    const item = await runInTenantContext(ctx, async (db) => {
        const [found] = await WorkItemRepository.listForFanOut(db, ctx, [row.workItemId]);
        return found ? { id: found.id, projectId: found.projectId, title: found.title, key: formatKey(found.project.keyPrefix, found.number) } : null;
    });
    // An item no longer live is named "a work item" on the bell: its title is not repeated.
    const unnamed: ItemFacts = { id: row.workItemId, title: null, key: null };
    // Rung only while the member is still ACTIVE: a deactivated one hears nothing.
    if (c.senderCheck !== 'VERIFIED') return settle(ctx, row, 'DROPPED', 'SENDER_UNVERIFIED', { ...base, ring: addressee?.status === 'ACTIVE' ? (item ?? unnamed) : null });

    const member = await resolveMemberContext({ tenantId: ctx.tenantId, userId: row.userId, job: 'comment-email-fetch', discriminator: row.id });
    if (!member) return settle(ctx, row, 'DROPPED', 'MEMBER_NOT_ACTIVE', base);
    if (!item) return settle(ctx, row, 'DROPPED', 'ITEM_UNAVAILABLE', { ...base, ring: unnamed });
    if (member.appPermissions.work_items?.comment !== true) return settle(ctx, row, 'DROPPED', 'NOT_ALLOWED', { ...base, ring: item });
    // Reads work items and its role sees the project: the same predicate a mention asks.
    const visible = await runInTenantContext(ctx, async (db) => (await mentionableAmong(db, ctx, item.projectId, [row.userId])).has(row.userId));
    if (!visible) return settle(ctx, row, 'DROPPED', 'NOT_ALLOWED', { ...base, ring: item });
    if (!c.body) return settle(ctx, row, 'DROPPED', 'NO_CONTENT', { ...base, ring: item });
    if (await runInTenantContext(ctx, (db) => CommentEmailRepository.processedByDedupeHash(db, ctx, c.dedupeHash))) return settle(ctx, row, 'DROPPED', 'DUPLICATE', base);

    const asMember: RequestContext = { ...member, emailReply: { addressId: row.addressId, inboundId: row.id } };
    const { addComment } = await import('./work-item-collab');
    try {
        await addComment(asMember, row.workItemId, { body: c.body }, {
            inTx: async (db, created) => {
                const settled = await CommentEmailRepository.settleProcessed(db, asMember, row.id, {
                    commentId: created.id,
                    sourceDedupeHash: c.dedupeHash,
                    senderCheck: c.senderCheck,
                    attachmentsDropped: dropped,
                });
                // Another attempt settled it first: this comment is not made.
                if (settled !== 1) throw new AppError('The reply was settled by another attempt.', 'COMMENT_EMAIL_RACED', 409);
                await CommentEmailRepository.markAddressUsed(db, asMember, row.addressId!, new Date());
                await logEvent(db, asMember, {
                    action: 'COMMENT_EMAIL_POSTED',
                    entityType: 'Comment',
                    entityId: created.id,
                    details: `A reply by email became a comment on ${item.key}`,
                    detailsJson: { category: 'entity_lifecycle', entityName: 'Comment', operation: 'created', summary: 'COMMENT_EMAIL_POSTED' },
                    metadata: { workItemId: row.workItemId, inboundId: row.id, attachmentsDropped: dropped },
                });
            },
        });
    } catch (err) {
        if (isUniqueViolation(err)) return settle(ctx, row, 'DROPPED', 'DUPLICATE', base);
        if (err instanceof AppError && err.code === 'COMMENT_EMAIL_RACED') return 'SKIPPED';
        if (err instanceof AppError && (err.status === 403 || err.status === 404)) return settle(ctx, row, 'DROPPED', 'NOT_ALLOWED', { ...base, ring: item });
        if (err instanceof AppError && err.status === 409) return settle(ctx, row, 'DROPPED', 'ITEM_UNAVAILABLE', { ...base, ring: item });
        if (err instanceof AppError && err.status === 400) return settle(ctx, row, 'DROPPED', 'NO_CONTENT', { ...base, ring: item });
        if (attempt >= COMMENT_EMAIL_MAX_ATTEMPTS) return settle(ctx, row, 'FAILED', 'FETCH_FAILED', base);
        await releaseLease(ctx, row);
        throw err;
    }
    logger.info('comment email posted', { component: 'comment-email', inboundId: row.id });
    return 'POSTED';
}

// ─── The sweep and the purge ──────────────────────────────────────────────

/** Queue again the pending replies of one workspace whose job was lost (no live lease, older than 15 minutes). */
export async function sweepCommentEmails(ctx: RequestContext, now: Date = new Date()): Promise<{ requeued: number }> {
    const stale = await runInTenantContext(ctx, (db) => CommentEmailRepository.stalePending(db, ctx, new Date(now.getTime() - COMMENT_EMAIL_STALE_MS), now));
    for (const r of stale) {
        // guardrail-allow: n+1 — one queue write per stale reply, bounded by COMMENT_EMAIL_SWEEP_TAKE.
        await enqueue('comment-email-fetch', { tenantId: ctx.tenantId, inboundId: r.id }, { jobId: commentEmailJobId(r.id, r.attempts) });
    }
    return { requeued: stale.length };
}

/** At most this many pages of each kind per workspace per run: the next run continues. */
const PURGE_MAX_PAGES = 20;

/** Remove one workspace's replies past retention and its expired addresses; one counts-only entry when anything went. */
export async function purgeCommentEmails(ctx: RequestContext, now: Date = new Date()): Promise<{ replies: number; addresses: number }> {
    let replies = 0;
    let addresses = 0;
    const before = new Date(now.getTime() - COMMENT_EMAIL_RETENTION_DAYS * DAY);
    for (let page = 0; page < PURGE_MAX_PAGES; page++) {
        // guardrail-allow: n+1 — one transaction per bounded page, so a backlog commits as it goes.
        const n = await runInTenantContext(ctx, (db) => CommentEmailRepository.purgeInbound(db, ctx, before));
        replies += n;
        if (n === 0) break;
    }
    for (let page = 0; page < PURGE_MAX_PAGES; page++) {
        // guardrail-allow: n+1 — one transaction per bounded page.
        const n = await runInTenantContext(ctx, (db) => CommentEmailRepository.purgeExpiredAddresses(db, ctx, now));
        addresses += n;
        if (n === 0) break;
    }
    if (replies + addresses > 0) {
        await runInTenantContext(ctx, (db) =>
            logEvent(db, ctx, {
                action: 'EMAIL_COMMENTS_PURGED',
                entityType: 'InboundCommentEmail',
                entityId: ctx.tenantId,
                details: `Purged ${replies} received repl(ies) and ${addresses} expired comment address(es)`,
                detailsJson: { category: 'data_lifecycle', operation: 'purged', recordCount: replies + addresses, model: 'InboundCommentEmail', reason: 'retention' },
                metadata: { replies, addresses, retentionDays: COMMENT_EMAIL_RETENTION_DAYS },
            }),
        );
    }
    return { replies, addresses };
}
