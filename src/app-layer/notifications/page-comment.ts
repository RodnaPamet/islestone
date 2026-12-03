/**
 * The page-comment bell (sub-phase 4.1d; docs/notifications.md, "Page
 * comments"; owner decisions 130 and 364): one `PAGE_COMMENTED` row per
 * watcher of a page when a person adds a comment or a reply to it, carrying
 * `pageId` for the Inbox's link. It names who commented and which page;
 * never the comment's text. In-app and the daily digest only (no immediate
 * email: decision 364). Deduplicated per comment and person. Written fresh
 * for Islestone, after `page-mention.ts`.
 */
import type { PrismaClient } from '@prisma/client';
import { publishNotificationEvent } from '@/lib/notifications/notification-bus';
import { insertedNotificationIds } from './inserted-ids';
import { isInAppTypeEnabled } from './settings';

/** The bell type this writer emits; `in-app-types.ts` lists it. */
export const PAGE_COMMENT_NOTIFICATION_TYPE = 'PAGE_COMMENTED' as const;

/** The title it writes. */
export const PAGE_COMMENT_NOTIFICATION_TITLE = 'New comment on a page';

export interface PageCommentNotificationTarget {
    tenantId: string;
    pageId: string;
    pageTitle: string;
    /** The comment the bell is about (the dedupe key's). */
    commentId: string;
    /** A reply to another comment rather than a new conversation. */
    reply: boolean;
    /** The bell's link: the page with the comment opened (`?comment=<id>`). */
    linkUrl: string;
    /** Who commented; absent when the name is not known. */
    commentedByName?: string | null;
}

/** 'Ada commented on "Title".' or 'Ada replied on "Title".' Never the text. */
export function pageCommentBody(t: Pick<PageCommentNotificationTarget, 'pageTitle' | 'commentedByName' | 'reply'>): string {
    const who = t.commentedByName?.trim() || 'Someone';
    return `${who} ${t.reply ? 'replied to a comment' : 'commented'} on "${t.pageTitle}".`;
}

export function buildPageCommentDedupeKey(t: Pick<PageCommentNotificationTarget, 'tenantId' | 'commentId'>, userId: string): string {
    return `${t.tenantId}:${PAGE_COMMENT_NOTIFICATION_TYPE}:${t.commentId}:${userId}`;
}

export async function createPageCommentNotifications(
    db: Pick<PrismaClient, 'notification' | 'tenantNotificationSettings' | 'notificationPreference'>,
    userIds: readonly string[],
    t: PageCommentNotificationTarget,
): Promise<{ created: number }> {
    if (userIds.length === 0) return { created: 0 };
    const enabled = await isInAppTypeEnabled(db, t.tenantId, PAGE_COMMENT_NOTIFICATION_TYPE, userIds);
    const recipients = [...new Set(userIds)].filter((id) => enabled.has(id));
    if (recipients.length === 0) return { created: 0 };

    const body = pageCommentBody(t);
    const rows = recipients.map((userId) => ({
        tenantId: t.tenantId,
        userId,
        type: PAGE_COMMENT_NOTIFICATION_TYPE,
        title: PAGE_COMMENT_NOTIFICATION_TITLE,
        body,
        linkUrl: t.linkUrl,
        pageId: t.pageId,
        dedupeKey: buildPageCommentDedupeKey(t, userId),
    }));

    const result = await db.notification.createMany({ data: rows, skipDuplicates: true });
    if (result.count > 0) {
        const inserted = await insertedNotificationIds(db, t.tenantId, rows.map((r) => r.dedupeKey));
        for (const row of rows) {
            const written = inserted.get(row.dedupeKey);
            if (!written) continue;
            publishNotificationEvent(t.tenantId, row.userId, {
                id: written.id,
                type: row.type,
                title: row.title,
                body: row.body,
                read: false,
                linkUrl: row.linkUrl,
                createdAt: written.createdAt.toISOString(),
            });
        }
    }
    return { created: result.count };
}
