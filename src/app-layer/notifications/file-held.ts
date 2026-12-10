/**
 * The file bells (sub-phase 4.4b; docs/porting/maps/4.4.md, "Notifications
 * and live updates"; ADR 0017; owner decisions 462 and 463): a file you
 * attached was quarantined by the malware check (`FILE_QUARANTINED`), or
 * could not be checked and is held (`FILE_UNCHECKED`). To the uploader, or to
 * the workspace's Owners when the uploader has left.
 *
 * In the bell only, never email (`IN_APP_ONLY_TYPES` and the CHECK
 * `NotificationPreference_in_app_only_types`), under each person's
 * preference: it asks `isInAppTypeEnabled` BEFORE it writes. The row names
 * the parent and "a file you attached", never the file's name; the link is
 * the item's page, or the page a page's file is on (4.4c), or the intake
 * request an email's file came with (4.4d: the uploader is the workspace's
 * system user, never a member, so the Owners hear). One per file and person (the dedupe key names the file).
 *
 * Written fresh for Islestone, in the shape of `time-off.ts`.
 */
import type { PrismaClient } from '@prisma/client';

import { notificationNotices, recordNotice } from '@/lib/live/collector';

import { isInAppTypeEnabled } from './settings';

export const FILE_HELD_NOTIFICATION_COPY = {
    FILE_QUARANTINED: { title: 'A file was quarantined' },
    FILE_UNCHECKED: { title: 'A file could not be checked' },
} as const;

export type FileHeldNotificationType = keyof typeof FILE_HELD_NOTIFICATION_COPY;

export interface FileHeldTarget {
    tenantId: string;
    type: FileHeldNotificationType;
    storedFileId: string;
    /** The uploader, or the workspace's Owners when the uploader has left. */
    userIds: readonly string[];
    /** Whether the recipients are the uploader (`you attached`) or Owners (`a member attached`). */
    toUploader: boolean;
    /** The parent item, when there is one still. */
    workItem: { id: string; key: string } | null;
    /** The file is a page's or a page comment's (4.4c): the body says "a page", never its title. */
    onPage?: boolean;
    /** The file came with an intake email (4.4d): nobody attached it; the body says so. */
    fromIntakeEmail?: boolean;
    linkUrl: string | null;
}

/** "A file you attached to ISL-12 was quarantined by the malware check." — never the file's name. */
export function fileHeldBody(t: Pick<FileHeldTarget, 'type' | 'toUploader' | 'workItem' | 'onPage' | 'fromIntakeEmail'>): string {
    const who = t.fromIntakeEmail ? 'A file attached to an intake email' : t.toUploader ? 'A file you attached' : 'A file a former member attached';
    const where = t.fromIntakeEmail ? (t.workItem ? `, now on ${t.workItem.key},` : '') : t.workItem ? ` to ${t.workItem.key}` : t.onPage ? ' to a page' : '';
    return t.type === 'FILE_QUARANTINED'
        ? `${who}${where} was quarantined by the malware check. It cannot be downloaded.`
        : `${who}${where} could not be checked for malware. It is held and cannot be downloaded.`;
}

export async function createFileHeldNotifications(
    db: Pick<PrismaClient, 'notification' | 'tenantNotificationSettings' | 'notificationPreference'>,
    t: FileHeldTarget,
): Promise<{ created: number }> {
    if (t.userIds.length === 0) return { created: 0 };
    const enabled = await isInAppTypeEnabled(db, t.tenantId, t.type, [...t.userIds]);
    const recipients = t.userIds.filter((u) => enabled.has(u));
    if (recipients.length === 0) return { created: 0 };
    const rows = recipients.map((userId) => ({
        tenantId: t.tenantId,
        userId,
        type: t.type,
        title: FILE_HELD_NOTIFICATION_COPY[t.type].title,
        body: fileHeldBody(t),
        linkUrl: t.linkUrl,
        workItemId: t.workItem?.id ?? null,
        dedupeKey: `${t.tenantId}:${t.type}:${t.storedFileId}:${userId}`,
    }));
    const result = await db.notification.createMany({ data: rows, skipDuplicates: true });
    if (result.count > 0) recordNotice(db, t.tenantId, ...notificationNotices(recipients));
    return { created: result.count };
}
