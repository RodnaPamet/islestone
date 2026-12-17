/**
 * The webhook bell (sub-phase 5.2c; owner decision 656): `WEBHOOK_HELD`, a
 * webhook was put on hold, to the ACTIVE holders of `integrations.manage` (at
 * most 50, the automation bells' pattern), in the bell only
 * (`IN_APP_ONLY_TYPES` and the CHECK `NotificationPreference_in_app_only_types`),
 * since no person owns a webhook (decision 653).
 *
 * The writer asks `isInAppTypeEnabled` before it writes and records a
 * `notification` change notice for each person it wrote a row for. The row
 * names the webhook and why it is held, never its URL's path or query and
 * never a payload; it links to the webhook's page in Settings. One row a
 * webhook, hold and person (the dedupe key names the hold's time).
 *
 * Written fresh for Islestone, in the shape of `notifications/automation.ts`.
 */
import type { WebhookHold } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
import { notificationNotices, recordNotice } from '@/lib/live/collector';
import { permissionsForMembership } from '@/lib/permissions';

import { insertedNotificationIds } from './inserted-ids';
import { isInAppTypeEnabled } from './settings';
import { tenantPageLink } from './tenant-link';

export const WEBHOOK_HELD_NOTIFICATION_TYPE = 'WEBHOOK_HELD' as const;
export const WEBHOOK_HELD_NOTIFICATION_TITLE = 'Webhook on hold';

/** At most this many holders of `integrations.manage` are rung. */
export const WEBHOOK_MANAGERS_NOTIFIED = 50;
const MANAGER_SCAN = 500;

type BellDb = PrismaTx;

const HOLD_SENTENCE: Record<WebhookHold, string> = {
    REPEATED_FAILURES: 'its deliveries have only failed for three days',
    PROJECT_ARCHIVED: 'its project was archived',
    URL_REFUSED: 'its URL was refused (it is not a public https address)',
};

export function webhookHeldBody(name: string, host: string, reason: WebhookHold): string {
    return `The webhook “${name}” (${host}) is on hold: ${HOLD_SENTENCE[reason]}. Events are not sent to it until it is turned on again in Settings → Webhooks.`;
}

/** The ACTIVE members who hold `integrations.manage`, most senior first, at most 50. */
export async function webhookManagers(db: PrismaTx, tenantId: string): Promise<string[]> {
    const memberships = await db.tenantMembership.findMany({
        where: { tenantId, status: 'ACTIVE' },
        orderBy: [{ role: 'asc' }, { userId: 'asc' }],
        take: MANAGER_SCAN,
        select: { userId: true, role: true, customRole: { select: { grantsJson: true, baseRole: true } } },
    });
    return memberships
        .filter((m) => permissionsForMembership(m).integrations?.manage === true)
        .slice(0, WEBHOOK_MANAGERS_NOTIFIED)
        .map((m) => m.userId);
}

/** One hold's bells. */
export async function createWebhookHeldNotifications(
    db: BellDb,
    tenantId: string,
    hold: { webhookId: string; name: string; host: string; reason: WebhookHold; heldAt: Date; tenantSlug: string | null },
): Promise<{ created: number; written: string[] }> {
    const managers = await webhookManagers(db, tenantId);
    if (managers.length === 0) return { created: 0, written: [] };
    const enabled = await isInAppTypeEnabled(db, tenantId, WEBHOOK_HELD_NOTIFICATION_TYPE, managers);
    const rows = managers
        .filter((userId) => enabled.has(userId))
        .map((userId) => ({
            tenantId,
            userId,
            type: WEBHOOK_HELD_NOTIFICATION_TYPE,
            title: WEBHOOK_HELD_NOTIFICATION_TITLE,
            body: webhookHeldBody(hold.name, hold.host, hold.reason),
            linkUrl: tenantPageLink(hold.tenantSlug, `/settings/webhooks/${encodeURIComponent(hold.webhookId)}`),
            workItemId: null,
            dedupeKey: `${tenantId}:WEBHOOK_HELD:${hold.webhookId}:${hold.heldAt.toISOString()}:${userId}`,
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
