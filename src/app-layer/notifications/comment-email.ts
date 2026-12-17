/**
 * The two bells of comment by email (sub-phase 5.4d; owner decisions 714 and
 * 715):
 *
 *   - `WORK_ITEM_COMMENTED`: someone else commented on an item you watch.
 *     Opt-in (its bell is off by default, `PREFERENCE_DEFAULTS`); a watcher
 *     who turned it on hears it in place of the "watched work item updated"
 *     bell for that comment. Who and which item, never the text (decision
 *     130 holds for the bell: decision 714 amends it for the email alone).
 *   - `EMAIL_COMMENT_NOT_POSTED`: your emailed reply to an item could not be
 *     posted (in-app only, `IN_APP_ONLY_TYPES`): never the reply's text, never
 *     an email, so an auto-responder can never loop with ours.
 *
 * Like every bell writer each asks `isInAppTypeEnabled` for its recipients
 * BEFORE it writes, inserts with `createMany({ skipDuplicates: true })` and
 * records the content-free `notification` change notice for the rows it
 * inserted. Written fresh for Islestone, in the shape of `mention.ts`.
 */
import type { PrismaClient } from '@prisma/client';

import { notificationNotices, recordNotice } from '@/lib/live/collector';
import { isInAppTypeEnabled } from './settings';

export const COMMENTED_NOTIFICATION_TYPE = 'WORK_ITEM_COMMENTED' as const;
export const COMMENTED_NOTIFICATION_TITLE = 'New comment on a watched work item';
export const COMMENT_NOT_POSTED_NOTIFICATION_TYPE = 'EMAIL_COMMENT_NOT_POSTED' as const;
export const COMMENT_NOT_POSTED_NOTIFICATION_TITLE = 'Your email reply was not posted';

type BellDb = Pick<PrismaClient, 'notification' | 'tenantNotificationSettings' | 'notificationPreference'>;

export interface CommentedNotificationTarget {
    tenantId: string;
    workItemId: string;
    workItemKey: string | null;
    workItemTitle: string;
    /** The bell's link, `/t/<slug>/…` (`tenantWorkItemPath`). */
    linkUrl: string;
    commentId: string;
    commentedByName?: string | null;
}

function label(key: string | null, title: string | null): string {
    if (title === null) return key ?? 'a work item';
    return key ? `${key} "${title}"` : `"${title}"`;
}

/** "Ada commented on ISL-12 "Title"." Never the text. */
export function commentedBody(t: Pick<CommentedNotificationTarget, 'workItemKey' | 'workItemTitle' | 'commentedByName'>): string {
    return `${t.commentedByName?.trim() || 'Someone'} commented on ${label(t.workItemKey, t.workItemTitle)}.`;
}

/**
 * Ring the watchers whose `WORK_ITEM_COMMENTED` bell is on; answers the set
 * the type may ring (whether or not a row was new), which the caller leaves
 * out of the watcher fan-out.
 */
export async function createCommentedNotifications(db: BellDb, userIds: readonly string[], t: CommentedNotificationTarget): Promise<{ rung: ReadonlySet<string>; created: number }> {
    if (userIds.length === 0) return { rung: new Set(), created: 0 };
    const enabled = await isInAppTypeEnabled(db, t.tenantId, COMMENTED_NOTIFICATION_TYPE, userIds);
    const recipients = [...new Set(userIds)].filter((id) => enabled.has(id));
    if (recipients.length === 0) return { rung: enabled, created: 0 };
    const body = commentedBody(t);
    const rows = recipients.map((userId) => ({
        tenantId: t.tenantId,
        userId,
        type: COMMENTED_NOTIFICATION_TYPE,
        title: COMMENTED_NOTIFICATION_TITLE,
        body,
        linkUrl: t.linkUrl,
        workItemId: t.workItemId,
        dedupeKey: `${t.tenantId}:${COMMENTED_NOTIFICATION_TYPE}:${t.workItemId}:${t.commentId}:${userId}`,
    }));
    const result = await db.notification.createMany({ data: rows, skipDuplicates: true });
    if (result.count > 0) recordNotice(db, t.tenantId, ...notificationNotices(rows.map((r) => r.userId)));
    return { rung: new Set(recipients), created: result.count };
}

/** Why a reply was not posted, as the bell says it (a closed set; never the text). */
export type CommentNotPostedReason = 'UNVERIFIED' | 'NOT_ALLOWED' | 'ITEM_UNAVAILABLE' | 'NO_CONTENT';

const REASON_SENTENCE: Record<CommentNotPostedReason, string> = {
    UNVERIFIED: 'Your email could not be verified as sent by you. Comment in Islestone instead.',
    NOT_ALLOWED: 'You can no longer comment on it.',
    ITEM_UNAVAILABLE: 'The item is deleted or its project is archived.',
    NO_CONTENT: 'No text was found above the quoted email.',
};

export interface CommentNotPostedTarget {
    tenantId: string;
    userId: string;
    /** The received reply: one bell per reply. */
    inboundId: string;
    workItemId: string;
    workItemKey: string | null;
    /** NULL for an item no longer live: the bell says "a work item". */
    workItemTitle: string | null;
    linkUrl: string;
    reason: CommentNotPostedReason;
}

/** "Your email reply to ISL-12 "Title" could not be posted. <why>" */
export function commentNotPostedBody(t: Pick<CommentNotPostedTarget, 'workItemKey' | 'workItemTitle' | 'reason'>): string {
    return `Your email reply to ${label(t.workItemKey, t.workItemTitle)} could not be posted. ${REASON_SENTENCE[t.reason]}`;
}

export async function createCommentNotPostedNotification(db: BellDb, t: CommentNotPostedTarget): Promise<{ created: number }> {
    const enabled = await isInAppTypeEnabled(db, t.tenantId, COMMENT_NOT_POSTED_NOTIFICATION_TYPE, [t.userId]);
    if (!enabled.has(t.userId)) return { created: 0 };
    const result = await db.notification.createMany({
        data: [
            {
                tenantId: t.tenantId,
                userId: t.userId,
                type: COMMENT_NOT_POSTED_NOTIFICATION_TYPE,
                title: COMMENT_NOT_POSTED_NOTIFICATION_TITLE,
                body: commentNotPostedBody(t),
                linkUrl: t.linkUrl,
                workItemId: t.workItemId,
                dedupeKey: `${t.tenantId}:${COMMENT_NOT_POSTED_NOTIFICATION_TYPE}:${t.inboundId}`,
            },
        ],
        skipDuplicates: true,
    });
    if (result.count > 0) recordNotice(db, t.tenantId, ...notificationNotices([t.userId]));
    return { created: result.count };
}
