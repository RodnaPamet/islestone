/**
 * What every work-item usecase shares: the response shape, the write gate
 * (the live, visible item in a writable project), the 404-versus-409 re-read
 * after a versioned write, and the post-commit notification emitters.
 *
 * The emitters keep inflect-compliance's posture
 * (`src/app-layer/usecases/task.ts` lines 1388–1592 at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e): they run AFTER the item's
 * transaction commits, each in a short transaction of its own, and swallow
 * their errors, so a notification failure never surfaces to (or rolls back)
 * the work-item operation. Each returns early without `ctx.tenantSlug`
 * (inflect's rule), which every HTTP context carries.
 */
import { createHash } from 'node:crypto';

import type { WorkflowStateCategory } from '@prisma/client';

import { createAssignmentNotification } from '../notifications/assignment';
import { createMentionNotifications } from '../notifications/mention';
import { createReviewNotifications } from '../notifications/review';
import { createWatcherNotifications, type WatcherActivityKind } from '../notifications/watcher';
import { createWorkItemDueNotification } from '../notifications/work-item-due';
import { enqueueEmail } from '../notifications/enqueue';
import { emailDeliveryFor, memberDeliveries } from '../notifications/settings';
import { FileRepository } from '../repositories/FileRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import {
    WorkItemRepository,
    WorkItemWatcherRepository,
    type WorkItemGateRow,
    type WorkItemListRow,
} from '../repositories/WorkItemRepository';
import type { ProjectVisibility } from '../policies/project-visibility';
import { reviewSummaryOf } from '../domain/review-steps';
import { formatKey } from '../domain/work-item-key';
import type { RequestContext } from '../types';
import type { ReviewNoticeOut } from './review-engine';
import { commentersAmong, commentReplyAddressesInTx, commentTextForEmailInTx } from './comment-email';
import type { ItemTextDocument } from '@/lib/pages/item-text';
import { env } from '@/env';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext } from '@/lib/db-context';
import { AppError, ConflictError, badRequest, notFound } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { tenantMyWorkPath, tenantWorkItemPath } from '@/lib/work-item-paths';
import { todayClock } from '@/lib/clock';

/** `YYYY-MM-DD` of a date-only column, or null. */
export function dateOnly(d: Date | null | undefined): string | null {
    return d ? d.toISOString().slice(0, 10) : null;
}

/** `YYYY-MM-DD` → the date-only value Prisma writes (UTC midnight). */
export function parseDateOnly(s: string | null | undefined): Date | null {
    return s ? new Date(`${s}T00:00:00.000Z`) : null;
}

/**
 * An item's custom-field values as the API returns them (sub-phase 2.4):
 * field id → a string (text, URL), a number, a `YYYY-MM-DD` date, `true`, an
 * option id (select), option ids (multi-select) or a user id (person).
 */
export function customFieldsOf(values: WorkItemListRow['customFieldValues'] | undefined): Record<string, string | number | boolean | string[]> {
    const out: Record<string, string | number | boolean | string[]> = {};
    for (const v of values ?? []) {
        switch (v.fieldType) {
            case 'TEXT':
            case 'URL':
                if (v.textValue !== null) out[v.fieldId] = v.textValue;
                break;
            case 'NUMBER':
                if (v.numberValue !== null) out[v.fieldId] = Number(v.numberValue);
                break;
            case 'DATE':
                if (v.dateValue) out[v.fieldId] = dateOnly(v.dateValue)!;
                break;
            case 'CHECKBOX':
                out[v.fieldId] = true;
                break;
            case 'SELECT':
                if (v.optionId) out[v.fieldId] = v.optionId;
                break;
            case 'MULTI_SELECT': {
                const held = out[v.fieldId];
                if (v.optionId) out[v.fieldId] = Array.isArray(held) ? [...held, v.optionId] : [v.optionId];
                break;
            }
            case 'PERSON':
                if (v.userId) out[v.fieldId] = v.userId;
                break;
        }
    }
    return out;
}

/** The list and response shape of a work item. */
export function toWorkItemDto(row: WorkItemListRow) {
    const { project, labels, startDate, dueDate, customFieldValues, priorityRank: _rank, recurrenceRule, occurrenceOn, reviewRounds, ...all } = row;
    void _rank;
    // A row read with its description (a create's or an update's) never carries
    // the stored text or document out here: the detail read answers the
    // description as a document (4.1g, `getWorkItem`), and a list row has none.
    const { description: _text, descriptionJson: _json, ...rest } = all as typeof all & { description?: unknown; descriptionJson?: unknown };
    void _text;
    void _json;
    return {
        ...rest,
        key: formatKey(project.keyPrefix, row.number),
        labelIds: labels.map((l) => l.labelId),
        startDate: dateOnly(startDate),
        dueDate: dateOnly(dueDate),
        customFields: customFieldsOf(customFieldValues),
        occurrenceOn: dateOnly(occurrenceOn),
        /** The item has a repeat set on it (2.5d). */
        repeats: recurrenceRule !== null,
        /** Where the item's review stands (2.8b): the list column and the board card's mark. */
        review: reviewSummaryOf(
            reviewRounds.map((r) => ({
                number: r.number,
                status: r.status,
                stepCount: r._count.steps,
                steps: r.steps.map((st) => ({ name: st.name, dueOn: dateOnly(st.dueOn), pendingCount: st._count.reviewers })),
            })),
        ),
    };
}

export type WorkItemDto = ReturnType<typeof toWorkItemDto>;

/** A list row with the item's own live, listed files counted (the paperclip; owner decision 517). */
export type WorkItemListDto = WorkItemDto & { attachmentCount: number };

/**
 * The paperclip (owner decision 517): one grouped count of a page's items'
 * own attachments, read after the page by `workItemId IN`, never a join or
 * a `_count` in the page's own read (Prisma's aggregated every attachment of
 * the workspace and took the list off its indexes). Only the list's reads
 * carry it: the list, a board column, My Work and the two live reads.
 */
export async function withAttachmentCounts<T extends { id: string }>(
    db: PrismaTx,
    ctx: RequestContext,
    rows: readonly T[],
): Promise<Array<T & { attachmentCount: number }>> {
    const counts = await FileRepository.countListedByItems(db, ctx, rows.map((r) => r.id));
    return rows.map((r) => ({ ...r, attachmentCount: counts.get(r.id) ?? 0 }));
}

/** The reminder zone, falling back to UTC when unset. */
export function notificationsTz(): string {
    return (env.NOTIFICATIONS_TZ as string | undefined) || 'UTC';
}

/**
 * The read gate (sub-phase 4.3c, an item's presence room): the live item,
 * visible to the caller, archived projects' items included as the detail
 * reads them; a missing, deleted or invisible item is a 404. One statement.
 */
export async function loadReadableItem(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, id: string): Promise<WorkItemGateRow> {
    const item = await WorkItemRepository.findVisible(db, ctx, v, id);
    if (!item) throw notFound('Work item not found');
    return item;
}

/**
 * The write gate: the live item, visible to the caller, in a project that is
 * not archived. A missing, deleted or invisible item (or one in a deleted
 * project) is a 404; an archived project's item is a 409.
 */
export async function loadWritableItem(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, id: string): Promise<WorkItemGateRow> {
    const item = await WorkItemRepository.findVisible(db, ctx, v, id);
    if (!item) throw notFound('Work item not found');
    assertProjectWritable(item.project);
    return item;
}

export function assertProjectWritable(project: { archivedAt: Date | null }) {
    if (project.archivedAt) {
        throw new ConflictError('The project is archived; unarchive it to change its work items.', { reason: 'PROJECT_ARCHIVED' });
    }
}

/**
 * Start after due is refused on write (roadmap 3.1a, ADR 0010 §3): 400
 * `START_AFTER_DUE`. Date-only values compare as their `YYYY-MM-DD` keys.
 * Rows written before 3.1 may break it: the schedule reports them
 * (`DATES_REVERSED`), and a write that changes neither date never asks.
 */
export function assertStartNotAfterDue(startDate: Date | string | null | undefined, dueDate: Date | string | null | undefined, workItemIds?: readonly string[]) {
    const start = typeof startDate === 'string' ? startDate : dateOnly(startDate);
    const due = typeof dueDate === 'string' ? dueDate : dateOnly(dueDate);
    if (start && due && start > due) {
        throw badRequest(`The start date (${start}) is after the due date (${due}).`, {
            reason: 'START_AFTER_DUE',
            ...(workItemIds ? { workItemIds: [...workItemIds] } : {}),
        });
    }
}

/** A visible item for a read, or a 404. */
export async function loadVisibleItem(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, id: string): Promise<WorkItemGateRow> {
    const item = await WorkItemRepository.findVisible(db, ctx, v, id);
    if (!item) throw notFound('Work item not found');
    return item;
}

/** 428: a title or description write must carry the version it was based on (ADR 0002 §9). */
export function preconditionRequired(): AppError {
    return new AppError(
        'Send the version you edited in an If-Match header: a title or description change must name it.',
        'PRECONDITION_REQUIRED',
        428,
    );
}

/**
 * After a versioned `updateMany` matched nothing: no live visible row is a
 * 404; a row with another version is a 409 carrying the current version and
 * row, so the client can retry when none of its fields changed underneath it.
 */
export async function throwWriteConflict(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, id: string): Promise<never> {
    const current = await WorkItemRepository.getById(db, ctx, v, id);
    if (!current) throw notFound('Work item not found');
    throw new ConflictError('The work item changed since you read it.', {
        reason: 'VERSION_CONFLICT',
        version: current.version,
        item: toWorkItemDto(current),
    });
}

/** The item's key from a gate row. */
export function keyOf(item: { number: number; project: { keyPrefix: string } }): string {
    return formatKey(item.project.keyPrefix, item.number);
}

// ─── Notifications (post-commit, fire-and-forget) ─────────────────────────

export interface AssignedItemForMail {
    id: string;
    title: string;
    key: string;
    typeName: string | null;
}

/**
 * Enqueue the assignment email INSIDE the caller's transaction (the outbox
 * row commits with the assignment). One item is the ordinary mail; two or
 * more from one bulk action are one digest (inflect-compliance #4278). Never
 * throws: `enqueueEmail` is `createMany({ skipDuplicates })`, which cannot
 * poison the transaction, and a missing address skips the mail.
 */
export async function enqueueAssignedEmail(
    db: PrismaTx,
    ctx: RequestContext,
    assigneeUserId: string,
    items: readonly AssignedItemForMail[],
): Promise<void> {
    if (items.length === 0 || !ctx.tenantSlug) return;
    // The assignee's preference under the workspace's ceiling (2.7c, owner
    // decision 132): only IMMEDIATE mails now; DAILY waits for the digest,
    // which lists the bell row.
    if ((await emailDeliveryFor(db, ctx.tenantId, 'WORK_ITEM_ASSIGNED', assigneeUserId)) !== 'IMMEDIATE') return;
    const contacts = await MembershipRepository.contactsOf(db, [assigneeUserId, ctx.userId]);
    const assignee = contacts.find((c) => c.id === assigneeUserId);
    if (!assignee?.email) return;
    const assigner = assigneeUserId === ctx.userId ? undefined : contacts.find((c) => c.id === ctx.userId)?.name ?? undefined;
    const assigneeName = assignee.name || assignee.email;
    if (items.length === 1) {
        const item = items[0]!;
        await enqueueEmail(db, {
            tenantId: ctx.tenantId,
            type: 'WORK_ITEM_ASSIGNED',
            toEmail: assignee.email,
            entityId: item.id,
            requestId: ctx.requestId,
            payload: {
                workItemTitle: item.title,
                workItemKey: item.key,
                workItemTypeName: item.typeName,
                assigneeName,
                assignerName: assigner,
                linkPath: tenantWorkItemPath(ctx.tenantSlug, item.id),
            },
        });
        return;
    }
    const digestKey = createHash('sha256').update(items.map((i) => i.id).sort().join(',')).digest('hex').slice(0, 32);
    await enqueueEmail(db, {
        tenantId: ctx.tenantId,
        type: 'WORK_ITEM_ASSIGNED',
        toEmail: assignee.email,
        entityId: `bulk:${digestKey}`,
        requestId: ctx.requestId,
        payload: {
            items: items.map((i) => ({ workItemTitle: i.title, workItemKey: i.key, workItemTypeName: i.typeName })),
            assigneeName,
            assignerName: assigner,
            linkPath: tenantMyWorkPath(ctx.tenantSlug),
        },
    });
}

/** The assignment bell for each item, after the commit. */
export async function emitAssignedBells(
    ctx: RequestContext,
    assigneeUserId: string,
    items: ReadonlyArray<{ id: string; title: string; key: string }>,
): Promise<void> {
    if (items.length === 0 || !ctx.tenantSlug) return;
    const tenantSlug = ctx.tenantSlug;
    try {
        await runInTenantContext(ctx, async (db) => {
            for (const item of items) {
                await createAssignmentNotification(db, 'WORK_ITEM_ASSIGNED', {
                    tenantId: ctx.tenantId,
                    assigneeUserId,
                    entityId: item.id,
                    entityLabel: item.title,
                    entityKey: item.key,
                    linkUrl: tenantWorkItemPath(tenantSlug, item.id),
                });
            }
        });
    } catch (err) {
        logger.warn('failed to create work-item-assigned notification', {
            component: 'notifications',
            workItemIds: items.map((i) => i.id),
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

/**
 * The waiting-on bell (2.4b, owner decision 105), after the commit: one
 * in-app notification to the person named, unless they named themselves, and
 * in the same short transaction the waiting-on email when their preference
 * for the type is IMMEDIATE (2.7c, owner decision 132; the default). Never
 * makes them accountable.
 */
export async function emitWaitingOnBell(
    ctx: RequestContext,
    userId: string | null,
    item: { id: string; title: string; key: string },
): Promise<void> {
    if (!userId || userId === ctx.userId || !ctx.tenantSlug) return;
    const tenantSlug = ctx.tenantSlug;
    try {
        await runInTenantContext(ctx, async (db) => {
            await createAssignmentNotification(db, 'WORK_ITEM_WAITING_ON', {
                tenantId: ctx.tenantId,
                assigneeUserId: userId,
                entityId: item.id,
                entityLabel: item.title,
                entityKey: item.key,
                linkUrl: tenantWorkItemPath(tenantSlug, item.id),
            });
            await enqueueWaitingOnEmail(db, ctx, userId, item);
        });
    } catch (err) {
        logger.warn('failed to create work-item-waiting-on notification', {
            component: 'notifications',
            workItemId: item.id,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

/**
 * The waiting-on email (2.7c): only when the person's preference for
 * `WORK_ITEM_WAITING_ON` is IMMEDIATE after the workspace's ceiling, and only
 * to an address on file. It names the item and who set it, never the
 * description.
 */
async function enqueueWaitingOnEmail(
    db: PrismaTx,
    ctx: RequestContext,
    userId: string,
    item: { id: string; title: string; key: string },
): Promise<void> {
    if (!ctx.tenantSlug) return;
    if ((await emailDeliveryFor(db, ctx.tenantId, 'WORK_ITEM_WAITING_ON', userId)) !== 'IMMEDIATE') return;
    const contacts = await MembershipRepository.contactsOf(db, [userId, ctx.userId]);
    const recipient = contacts.find((c) => c.id === userId);
    if (!recipient?.email) return;
    const setter = contacts.find((c) => c.id === ctx.userId)?.name ?? undefined;
    await enqueueEmail(db, {
        tenantId: ctx.tenantId,
        type: 'WORK_ITEM_WAITING_ON',
        toEmail: recipient.email,
        entityId: item.id,
        requestId: ctx.requestId,
        payload: {
            recipientName: recipient.name || recipient.email,
            setterName: setter,
            workItemTitle: item.title,
            workItemKey: item.key,
            linkPath: tenantWorkItemPath(ctx.tenantSlug, item.id),
        },
    });
}

/**
 * The due reminder, when an item's due date is on a window today: to its
 * assignee and to the person it waits on (owner decision 137; one reminder
 * when they are the same person, unassigned items included).
 */
export async function emitDueBell(
    ctx: RequestContext,
    item: {
        id: string;
        title: string;
        key: string;
        dueDate: Date | null;
        assigneeId: string | null;
        waitingOnUserId?: string | null;
        stateCategory: WorkflowStateCategory;
    },
): Promise<void> {
    if (!ctx.tenantSlug || !item.dueDate || (!item.assigneeId && !item.waitingOnUserId)) return;
    if (item.stateCategory === 'DONE' || item.stateCategory === 'CANCELLED') return;
    const tenantSlug = ctx.tenantSlug;
    try {
        await runInTenantContext(ctx, (db) =>
            createWorkItemDueNotification(
                db,
                {
                    id: item.id,
                    tenantId: ctx.tenantId,
                    tenantSlug,
                    title: item.title,
                    key: item.key,
                    dueDate: item.dueDate!,
                    assigneeUserId: item.assigneeId,
                    waitingOnUserId: item.waitingOnUserId ?? null,
                },
                todayClock(notificationsTz()),
                notificationsTz(),
            ),
        );
    } catch (err) {
        logger.warn('failed to create work-item-due notification', {
            component: 'notifications',
            workItemId: item.id,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

export interface WatcherEvent {
    workItemId: string;
    kind: WatcherActivityKind;
    discriminator: string;
    detail: string;
    /**
     * Watchers this event does not ring: the people the same write mentioned
     * (2.7d), who get the mention instead of a second "new comment".
     */
    skipUserIds?: readonly string[];
}

/**
 * Fan activity out to the items' WATCHERS, after the commit, excluding the
 * actor (nobody is notified of their own action). The items and watchers
 * are read in one query each (`listForFanOut`, `listByWorkItemIds`): live
 * items in live, unarchived projects, ACTIVE watchers only.
 */
export async function emitWatcherActivity(ctx: RequestContext, events: readonly WatcherEvent[]): Promise<void> {
    if (events.length === 0 || !ctx.tenantSlug) return;
    const tenantSlug = ctx.tenantSlug;
    try {
        await runInTenantContext(ctx, async (db) => {
            const ids = [...new Set(events.map((e) => e.workItemId))];
            const items = new Map((await WorkItemRepository.listForFanOut(db, ctx, ids)).map((i) => [i.id, i]));
            const watchers = await WorkItemWatcherRepository.listByWorkItemIds(db, ctx, ids);
            for (const e of events) {
                const item = items.get(e.workItemId);
                if (!item) continue;
                const skip = new Set(e.skipUserIds ?? []);
                const recipients = watchers
                    .filter((w) => w.workItemId === e.workItemId && w.userId !== ctx.userId && !skip.has(w.userId))
                    .map((w) => w.userId);
                await createWatcherNotifications(db, recipients, {
                    tenantId: ctx.tenantId,
                    workItemId: item.id,
                    workItemKey: formatKey(item.project.keyPrefix, item.number),
                    workItemTitle: item.title,
                    linkUrl: tenantWorkItemPath(tenantSlug, item.id),
                    kind: e.kind,
                    discriminator: e.discriminator,
                    detail: e.detail,
                });
            }
        });
    } catch (err) {
        logger.warn('failed to fan work-item activity out to watchers', {
            component: 'notifications',
            workItemIds: events.map((e) => e.workItemId),
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

/**
 * The mention bell and email (sub-phase 2.7d; owner decisions 128 and 130),
 * after the commit, to the people the write newly mentioned
 * (`recordMentionsInTx` never returns the author). In one short transaction:
 * the bell rows (`createMentionNotifications`, which asks each person's
 * preference), then, for each person whose mention email is IMMEDIATE (the
 * default), the email. Both say who mentioned them, on which item, with a
 * link; never the comment's or the description's text.
 */
export async function emitMentionBells(
    ctx: RequestContext,
    item: { id: string; title: string; key: string },
    source: { commentId: string | null; document?: ItemTextDocument },
    userIds: readonly string[],
): Promise<void> {
    const recipients = [...new Set(userIds)].filter((id) => id !== ctx.userId);
    if (recipients.length === 0 || !ctx.tenantSlug) return;
    const tenantSlug = ctx.tenantSlug;
    try {
        await runInTenantContext(ctx, async (db) => {
            const contacts = await MembershipRepository.contactsOf(db, [...recipients, ctx.userId]);
            const byId = new Map(contacts.map((c) => [c.id, c]));
            const mentionedByName = byId.get(ctx.userId)?.name ?? undefined;
            const linkPath = tenantWorkItemPath(tenantSlug, item.id);
            await createMentionNotifications(db, recipients, {
                tenantId: ctx.tenantId,
                workItemId: item.id,
                workItemKey: item.key,
                workItemTitle: item.title,
                linkUrl: linkPath,
                commentId: source.commentId,
                mentionedByName,
            });
            const deliveries = await memberDeliveries(db, ctx.tenantId, 'WORK_ITEM_MENTIONED', recipients);
            const mailed = recipients.filter((id) => deliveries.get(id)?.email === 'IMMEDIATE' && byId.get(id)?.email);
            // A comment's mention email carries its text and the person's
            // reply address while comment by email is open (5.4d, decision
            // 714); a description's carries neither.
            const commentSource = source.commentId !== null && source.document !== undefined && mailed.length > 0;
            const text = commentSource ? await commentTextForEmailInTx(db, ctx, source.document) : undefined;
            const addresses = commentSource ? await commentReplyAddressesInTx(db, ctx, item.id, await commentersAmong(db, ctx, mailed)) : new Map<string, string>();
            for (const userId of mailed) {
                const recipient = byId.get(userId);
                if (!recipient?.email) continue;
                const replyTo = addresses.get(userId);
                // An outbox row per person, at most MAX_MENTIONS_PER_TEXT; `enqueueEmail` is a write.
                await enqueueEmail(db, {
                    tenantId: ctx.tenantId,
                    type: 'WORK_ITEM_MENTIONED',
                    toEmail: recipient.email,
                    entityId: `${item.id}:${source.commentId ?? 'description'}`,
                    requestId: ctx.requestId,
                    ...(replyTo ? { replyTo } : {}),
                    payload: {
                        recipientName: recipient.name || recipient.email,
                        mentionedByName,
                        where: source.commentId ? 'comment' : 'description',
                        workItemTitle: item.title,
                        workItemKey: item.key,
                        linkPath,
                        ...(text ? { comment: text } : {}),
                        ...(commentSource ? { replyable: replyTo !== undefined } : {}),
                    },
                });
            }
        });
    } catch (err) {
        logger.warn('failed to create work-item-mentioned notification', {
            component: 'notifications',
            workItemId: item.id,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

/**
 * The review bells and emails (sub-phase 2.8a; owner decision 161), after the
 * commit, from the notices the review engine returned
 * (`src/app-layer/usecases/review-engine.ts`). In one short transaction, per
 * notice: the bell rows (`createReviewNotifications`, which asks each
 * person's preference), then for a request or a return the email to each
 * person whose preference for the type is IMMEDIATE (the default). Nobody is
 * told of their own act. Each names who, which item and which step; never the
 * response text (decision 157).
 */
export async function emitReviewNotices(ctx: RequestContext, notices: readonly ReviewNoticeOut[]): Promise<string[]> {
    const reached = new Set<string>();
    if (notices.length === 0 || !ctx.tenantSlug) return [];
    const tenantSlug = ctx.tenantSlug;
    try {
        await runInTenantContext(ctx, async (db) => {
            const people = [...new Set(notices.flatMap((n) => [...n.userIds, ...(n.actorUserId ? [n.actorUserId] : [])]))];
            const byId = new Map((await MembershipRepository.contactsOf(db, people)).map((c) => [c.id, c]));
            for (const n of notices) {
                // Nobody is told of their own act: the actor named, else the caller.
                const recipients = [...new Set(n.userIds)].filter((id) => id !== (n.actorUserId ?? ctx.userId));
                if (recipients.length === 0) continue;
                const linkPath = tenantWorkItemPath(tenantSlug, n.item.id);
                const actorName = n.actorUserId ? byId.get(n.actorUserId)?.name ?? undefined : undefined;
                const notice =
                    n.notice.kind === 'requested'
                        ? { ...n.notice, requestedByName: actorName }
                        : n.notice.kind === 'returned'
                          ? { ...n.notice, byName: actorName }
                          : n.notice;
                // guardrail-allow: n+1 — one batch write per notice; a write path has at most a few notices.
                await createReviewNotifications(db, recipients, { tenantId: ctx.tenantId, workItemId: n.item.id, workItemKey: n.item.key, workItemTitle: n.item.title, linkUrl: linkPath }, notice);
                for (const r of recipients) reached.add(r);
                const emailType = n.notice.kind === 'requested' ? 'WORK_ITEM_REVIEW_REQUESTED' : n.notice.kind === 'returned' ? 'WORK_ITEM_REVIEW_RETURNED' : null;
                if (!emailType || !('stepName' in n.notice)) continue;
                const deliveries = await memberDeliveries(db, ctx.tenantId, emailType, recipients);
                for (const userId of recipients) {
                    if (deliveries.get(userId)?.email !== 'IMMEDIATE') continue;
                    const recipient = byId.get(userId);
                    if (!recipient?.email) continue;
                    // An outbox row per person; `enqueueEmail` is a write.
                    await enqueueEmail(db, {
                        tenantId: ctx.tenantId,
                        type: emailType,
                        toEmail: recipient.email,
                        entityId: `${n.item.id}:${n.notice.stepId}`,
                        requestId: ctx.requestId,
                        payload: {
                            recipientName: recipient.name || recipient.email,
                            actorName,
                            stepName: n.notice.stepName,
                            workItemTitle: n.item.title,
                            workItemKey: n.item.key,
                            linkPath,
                        },
                    });
                }
            }
        });
    } catch (err) {
        logger.warn('failed to create review notifications', {
            component: 'notifications',
            workItemIds: [...new Set(notices.map((n) => n.item.id))],
            error: err instanceof Error ? err.message : String(err),
        });
    }
    return [...reached];
}
