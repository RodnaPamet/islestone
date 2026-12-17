/**
 * The chat bell (sub-phase 5.4a; the map's "Connecting", "Slack's own events
 * keep the connection honest"): `CHAT_CONNECTION_STOPPED`, Slack said the app
 * was uninstalled from a Slack workspace or its token revoked, so the
 * workspace's connection to it stopped. To the ACTIVE holders of
 * `integrations.manage` (at most 50, the webhook bell's readers), in the bell
 * only (`IN_APP_ONLY_TYPES` and the CHECK
 * `NotificationPreference_in_app_only_types`), since no person owns a
 * connection.
 *
 * The writer asks `isInAppTypeEnabled` before it writes and records a
 * `notification` change notice for each person it wrote a row for. The row
 * names the provider and why it stopped, never the Slack workspace's name;
 * it links to Settings → Chat. One row a connection, stop and person.
 *
 * Written fresh for Islestone, in the shape of `notifications/webhook.ts`.
 */
import type { ChatConnectionStopReason } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
import { notificationNotices, recordNotice } from '@/lib/live/collector';

import { insertedNotificationIds } from './inserted-ids';
import { isInAppTypeEnabled } from './settings';
import { tenantPageLink } from './tenant-link';
import { webhookManagers } from './webhook';

export const CHAT_CONNECTION_STOPPED_NOTIFICATION_TYPE = 'CHAT_CONNECTION_STOPPED' as const;
export const CHAT_CONNECTION_STOPPED_NOTIFICATION_TITLE = 'Slack disconnected';

const STOP_SENTENCE: Record<ChatConnectionStopReason, string> = {
    UNINSTALLED_AT_PROVIDER: 'the Islestone app was removed from the Slack workspace',
    TOKEN_REFUSED: "Slack revoked the Islestone app's access",
};

export function chatConnectionStoppedBody(reason: ChatConnectionStopReason): string {
    return `A Slack workspace is no longer connected: ${STOP_SENTENCE[reason]}. Previews and "Create work item" stop there until an Owner or Admin connects it again in Settings → Chat.`;
}

/** One stop's bells. */
export async function createChatConnectionStoppedNotifications(
    db: PrismaTx,
    tenantId: string,
    stop: { connectionId: string; reason: ChatConnectionStopReason; stoppedAt: Date; tenantSlug: string | null },
): Promise<{ created: number; written: string[] }> {
    const managers = await webhookManagers(db, tenantId);
    if (managers.length === 0) return { created: 0, written: [] };
    const enabled = await isInAppTypeEnabled(db, tenantId, CHAT_CONNECTION_STOPPED_NOTIFICATION_TYPE, managers);
    const rows = managers
        .filter((userId) => enabled.has(userId))
        .map((userId) => ({
            tenantId,
            userId,
            type: CHAT_CONNECTION_STOPPED_NOTIFICATION_TYPE,
            title: CHAT_CONNECTION_STOPPED_NOTIFICATION_TITLE,
            body: chatConnectionStoppedBody(stop.reason),
            linkUrl: tenantPageLink(stop.tenantSlug, '/settings/chat'),
            workItemId: null,
            dedupeKey: `${tenantId}:CHAT_CONNECTION_STOPPED:${stop.connectionId}:${stop.stoppedAt.toISOString()}:${userId}`,
        }));
    if (rows.length === 0) return { created: 0, written: [] };
    const result = await db.notification.createMany({ data: rows, skipDuplicates: true });
    const written: string[] = [];
    if (result.count > 0) {
        const inserted = await insertedNotificationIds(db, tenantId, rows.map((r) => r.dedupeKey));
        for (const row of rows) if (inserted.get(row.dedupeKey)) written.push(row.userId);
        recordNotice(db, tenantId, ...notificationNotices(written));
    }
    return { created: result.count, written };
}
