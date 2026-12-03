/**
 * The page-mention bell (sub-phase 4.1c; docs/notifications.md, "Page
 * mentions"; owner decisions 130 and 364): one `PAGE_MENTIONED` row per
 * person newly mentioned in a page's body, carrying `pageId` for the Inbox's
 * link. It names who mentioned them and which page; never the page's text.
 * Deduplicated per page, person and day. Written fresh for Islestone, after
 * `mention.ts`.
 */
import type { PrismaClient } from '@prisma/client';
import { publishNotificationEvent } from '@/lib/notifications/notification-bus';
import { insertedNotificationIds } from './inserted-ids';
import { isInAppTypeEnabled } from './settings';

/** The bell type this writer emits; `in-app-types.ts` lists it. */
export const PAGE_MENTION_NOTIFICATION_TYPE = 'PAGE_MENTIONED' as const;

/** The title it writes. */
export const PAGE_MENTION_NOTIFICATION_TITLE = 'You were mentioned on a page';

export interface PageMentionNotificationTarget {
    tenantId: string;
    pageId: string;
    pageTitle: string;
    /** The bell's link, `/t/<slug>/pages/<id>` (`tenantPagePath`). */
    linkUrl: string;
    /** Who mentioned them; absent when the name is not known. */
    mentionedByName?: string | null;
}

/** 'Ada mentioned you on "Title".' Never the text. */
export function pageMentionBody(t: Pick<PageMentionNotificationTarget, 'pageTitle' | 'mentionedByName'>): string {
    const who = t.mentionedByName?.trim() || 'Someone';
    return `${who} mentioned you on "${t.pageTitle}".`;
}

export function buildPageMentionDedupeKey(t: Pick<PageMentionNotificationTarget, 'tenantId' | 'pageId'>, userId: string, now: Date = new Date()): string {
    const ymd = now.toISOString().slice(0, 10);
    return `${t.tenantId}:${PAGE_MENTION_NOTIFICATION_TYPE}:${t.pageId}:${userId}:${ymd}`;
}

export async function createPageMentionNotifications(
    db: Pick<PrismaClient, 'notification' | 'tenantNotificationSettings' | 'notificationPreference'>,
    userIds: readonly string[],
    t: PageMentionNotificationTarget,
    now: Date = new Date(),
): Promise<{ created: number }> {
    if (userIds.length === 0) return { created: 0 };
    const enabled = await isInAppTypeEnabled(db, t.tenantId, PAGE_MENTION_NOTIFICATION_TYPE, userIds);
    const recipients = [...new Set(userIds)].filter((id) => enabled.has(id));
    if (recipients.length === 0) return { created: 0 };

    const body = pageMentionBody(t);
    const rows = recipients.map((userId) => ({
        tenantId: t.tenantId,
        userId,
        type: PAGE_MENTION_NOTIFICATION_TYPE,
        title: PAGE_MENTION_NOTIFICATION_TITLE,
        body,
        linkUrl: t.linkUrl,
        pageId: t.pageId,
        dedupeKey: buildPageMentionDedupeKey(t, userId, now),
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
