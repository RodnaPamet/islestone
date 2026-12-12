/**
 * Daily job: the reminder that an API key expires within 7 days (sub-phase
 * 5.2a; docs/porting/maps/5.2.md, "Jobs"; owner decision 649).
 *
 * Only keys with an expiry are read, on the partial index
 * `TenantApiKey_expiring` (a key with none is never read and gets no
 * reminder), live, in live workspaces, across workspaces under
 * `runWithoutRls({ reason: 'cross-tenant-sweep' })`. Each workspace's bells
 * are then written INSIDE its own context, as its system user. The window is
 * "from now to 7 days ahead", so a day the job did not run loses no reminder;
 * the dedupe key (the key and its expiry) rings each key once per expiry date.
 * Expiry itself is checked when a key is verified, never here.
 *
 * Written fresh for Islestone.
 */
import { buildTenantSystemJobContext } from '../context-system';
import { createApiKeyExpiringNotifications } from '../notifications/api-key';
import { tenantPageLink } from '../notifications/tenant-link';
import { ApiKeyRepository, type ExpiringApiKeyRow } from '../repositories/ApiKeyRepository';
import { runInTenantContext } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { logger } from '@/lib/observability/logger';
import { runJob } from '@/lib/observability/job-runner';

export interface ApiKeyExpiryOptions {
    tenantId?: string;
    now?: Date;
}

export interface ApiKeyExpiryResult {
    tenants: number;
    failedTenants: number;
    keys: number;
    reminded: number;
}

/** How far ahead a reminder looks (decision 649: 7 days before). */
export const API_KEY_EXPIRY_REMINDER_DAYS = 7;

/** Keys read in one run, at most (a bound far above any deployment: 500 live keys a workspace). */
const KEY_SWEEP_TAKE = 50_000;

export async function processApiKeyExpiry(options: ApiKeyExpiryOptions = {}): Promise<ApiKeyExpiryResult> {
    return runJob('api-key-expiry', async () => {
        const now = options.now ?? new Date();
        const to = new Date(now.getTime() + API_KEY_EXPIRY_REMINDER_DAYS * 24 * 60 * 60 * 1000);
        const rows = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) => ApiKeyRepository.expiringBetween(db, now, to, KEY_SWEEP_TAKE));
        const byTenant = new Map<string, ExpiringApiKeyRow[]>();
        for (const row of rows) {
            if (options.tenantId && row.tenantId !== options.tenantId) continue;
            const list = byTenant.get(row.tenantId) ?? [];
            list.push(row);
            byTenant.set(row.tenantId, list);
        }
        const result: ApiKeyExpiryResult = { tenants: 0, failedTenants: 0, keys: 0, reminded: 0 };
        for (const [tenantId, keys] of byTenant) {
            try {
                // guardrail-allow: n+1 — one workspace per pass, each in its own context.
                const ctx = await buildTenantSystemJobContext({ tenantId, job: 'api-key-expiry' });
                const r = await runInTenantContext(ctx, (db) =>
                    createApiKeyExpiringNotifications(
                        db,
                        tenantId,
                        keys.map((k) => ({
                            tenantId,
                            userId: k.userId,
                            keyId: k.id,
                            name: k.name,
                            keyPrefix: k.keyPrefix,
                            expiresAt: k.expiresAt,
                            linkUrl: tenantPageLink(k.tenantSlug, '/settings/api-keys'),
                        })),
                    ),
                );
                result.tenants += 1;
                result.keys += keys.length;
                result.reminded += r.created;
            } catch (err) {
                // One workspace's failure never stops the others; a retry is deduplicated.
                result.failedTenants += 1;
                logger.error('api key expiry reminder failed for a workspace', {
                    component: 'jobs',
                    tenantId,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }
        logger.info('api key expiry reminders written', { component: 'jobs', ...result });
        return result;
    });
}
