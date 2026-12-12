/**
 * Hourly job: idempotent requests past their 24 hours (sub-phase 5.2b;
 * docs/porting/maps/5.2.md, "Jobs"; owner decision 643).
 *
 * The workspaces holding an `ApiIdempotentRequest` past its expiry are found
 * under `runWithoutRls({ reason: 'cross-tenant-sweep' })`, deleted workspaces
 * skipped; each is then purged INSIDE its own context as its system user, in
 * bounded pages (`purgeExpiredIdempotentRequests`). A row past its expiry is
 * already a new value to the API (a request that meets one takes it over), so
 * the purge only keeps the table small; a run that misses one loses nothing.
 * Counts only, in the log: a row is a cache of an answer, never a record.
 *
 * Written fresh for Islestone.
 */
import { buildTenantSystemJobContext } from '../context-system';
import { purgeExpiredIdempotentRequests } from '../usecases/api-idempotency';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { logger } from '@/lib/observability/logger';
import { runJob } from '@/lib/observability/job-runner';

const TENANT_SWEEP_TAKE = 100_000;

export interface ApiIdempotencyPurgeOptions {
    tenantId?: string;
    now?: Date;
}

export interface ApiIdempotencyPurgeResult {
    tenants: number;
    failedTenants: number;
    purged: number;
}

/** The live workspaces with at least one row past its expiry. */
async function tenantsToPurge(tenantId: string | undefined, now: Date) {
    return runWithoutRls({ reason: 'cross-tenant-sweep' }, async (db) => {
        const rows = await db.apiIdempotentRequest.findMany({
            where: { ...(tenantId ? { tenantId } : {}), expiresAt: { lte: now } },
            distinct: ['tenantId'],
            take: TENANT_SWEEP_TAKE,
            select: { tenantId: true },
        });
        const ids = rows.map((r) => r.tenantId);
        if (ids.length === 0) return [];
        return db.tenant.findMany({
            where: { id: { in: ids }, deletedAt: null },
            orderBy: { id: 'asc' },
            take: TENANT_SWEEP_TAKE,
            select: { id: true, slug: true },
        });
    });
}

export async function processApiIdempotencyPurge(options: ApiIdempotencyPurgeOptions = {}): Promise<ApiIdempotencyPurgeResult> {
    return runJob('api-idempotency-purge', async () => {
        const now = options.now ?? new Date();
        const result: ApiIdempotencyPurgeResult = { tenants: 0, failedTenants: 0, purged: 0 };
        for (const tenant of await tenantsToPurge(options.tenantId, now)) {
            try {
                // guardrail-allow: n+1 — one workspace per pass, each in its own context.
                const ctx = await buildTenantSystemJobContext({ tenantId: tenant.id, tenantSlug: tenant.slug, job: 'api-idempotency-purge' });
                result.purged += await purgeExpiredIdempotentRequests(ctx, now);
                result.tenants += 1;
            } catch (err) {
                result.failedTenants += 1;
                logger.error('api idempotency purge failed for a workspace', {
                    component: 'jobs',
                    tenantId: tenant.id,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }
        logger.info('api idempotency purge finished', { component: 'jobs', ...result });
        return result;
    });
}
