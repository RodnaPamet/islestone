/**
 * The API key bells (sub-phase 5.2a; docs/porting/maps/5.2.md, "The model";
 * ADR 0020): `API_KEY_EXPIRING`, a key of yours expires in 7 days (only a key
 * with an expiry, decision 649; by email in the daily digest by preference),
 * and `API_KEY_REVOKED`, a holder of `api_keys.manage` revoked a key of yours
 * (the bell only: `IN_APP_ONLY_TYPES` and the CHECK
 * `NotificationPreference_in_app_only_types`).
 *
 * Every writer asks `isInAppTypeEnabled` BEFORE it writes. A row names the
 * key by its name and display prefix, never the key or its hash; `workItemId`
 * is NULL; the link is Settings → API keys. One bell a key and expiry date, or
 * a key and revocation (the dedupe key).
 *
 * Written fresh for Islestone, in the shape of `time-off.ts`.
 */
import type { PrismaClient } from '@prisma/client';

import type { RequestContext } from '../types';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { runInTenantContext } from '@/lib/db-context';
import { notificationNotices, recordNotice } from '@/lib/live/collector';
import { logger } from '@/lib/observability/logger';

import { isInAppTypeEnabled } from './settings';
import { resolveTenantSlugForLinks, tenantPageLink } from './tenant-link';

export const API_KEY_NOTIFICATION_COPY = {
    API_KEY_EXPIRING: { title: 'An API key of yours expires soon' },
    API_KEY_REVOKED: { title: 'An API key of yours was revoked' },
} as const;

export type ApiKeyNotificationType = keyof typeof API_KEY_NOTIFICATION_COPY;

type BellDb = Pick<PrismaClient, 'notification' | 'tenantNotificationSettings' | 'notificationPreference'>;

/** "7 Dec 2026", in UTC (an expiry is a moment; the day it falls on in UTC). */
function shortDay(d: Date): string {
    const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
    return `${d.getUTCDate()} ${month} ${d.getUTCFullYear()}`;
}

export function apiKeyExpiringBody(name: string, keyPrefix: string, expiresAt: Date): string {
    return `Your API key “${name}” (${keyPrefix}…) expires on ${shortDay(expiresAt)}. Replace it in Settings → API keys before then.`;
}

export function apiKeyRevokedBody(name: string, keyPrefix: string, actorName: string): string {
    return `${actorName} revoked your API key “${name}” (${keyPrefix}…). Requests made with it are refused from now on.`;
}

export interface ExpiringKeyBell {
    tenantId: string;
    userId: string;
    keyId: string;
    name: string;
    keyPrefix: string;
    expiresAt: Date;
    linkUrl: string | null;
}

/** The expiry job's bells, for one workspace's keys. */
export async function createApiKeyExpiringNotifications(db: BellDb, tenantId: string, keys: readonly ExpiringKeyBell[]): Promise<{ created: number }> {
    if (keys.length === 0) return { created: 0 };
    const enabled = await isInAppTypeEnabled(db, tenantId, 'API_KEY_EXPIRING', [...new Set(keys.map((k) => k.userId))]);
    const rows = keys
        .filter((k) => enabled.has(k.userId))
        .map((k) => ({
            tenantId,
            userId: k.userId,
            type: 'API_KEY_EXPIRING' as const,
            title: API_KEY_NOTIFICATION_COPY.API_KEY_EXPIRING.title,
            body: apiKeyExpiringBody(k.name, k.keyPrefix, k.expiresAt),
            linkUrl: k.linkUrl,
            workItemId: null,
            dedupeKey: `${tenantId}:API_KEY_EXPIRING:${k.keyId}:${k.expiresAt.toISOString()}`,
        }));
    if (rows.length === 0) return { created: 0 };
    const result = await db.notification.createMany({ data: rows, skipDuplicates: true });
    if (result.count > 0) recordNotice(db, tenantId, ...notificationNotices(rows.map((r) => r.userId)));
    return { created: result.count };
}

/** After an admin's revoke commits: the person's bell. Never throws. */
export async function createApiKeyRevokedNotification(
    ctx: RequestContext,
    t: { keyId: string; userId: string; name: string; keyPrefix: string },
): Promise<void> {
    try {
        await runInTenantContext(ctx, async (db) => {
            const enabled = await isInAppTypeEnabled(db, ctx.tenantId, 'API_KEY_REVOKED', [t.userId]);
            if (!enabled.has(t.userId)) return;
            const [actor] = await MembershipRepository.contactsOf(db, [ctx.userId]);
            const slug = await resolveTenantSlugForLinks(db, ctx);
            const row = {
                tenantId: ctx.tenantId,
                userId: t.userId,
                type: 'API_KEY_REVOKED' as const,
                title: API_KEY_NOTIFICATION_COPY.API_KEY_REVOKED.title,
                body: apiKeyRevokedBody(t.name, t.keyPrefix, actor?.name?.trim() || 'An admin'),
                linkUrl: tenantPageLink(slug, '/settings/api-keys'),
                workItemId: null,
                dedupeKey: `${ctx.tenantId}:API_KEY_REVOKED:${t.keyId}`,
            };
            const result = await db.notification.createMany({ data: [row], skipDuplicates: true });
            if (result.count > 0) recordNotice(db, ctx.tenantId, ...notificationNotices([t.userId]));
        });
    } catch (err) {
        logger.warn('failed to create api key revoked notification', { component: 'notifications', error: err instanceof Error ? err.message : String(err) });
    }
}
