/**
 * The two scheduled jobs of comment by email (sub-phase 5.4d):
 *
 *   - `comment-email-sweep`: every 15 minutes, a pending reply whose fetch
 *     job was lost (no live lease, received more than 15 minutes ago) is
 *     queued again;
 *   - `comment-email-purge`: 04:25 UTC, received replies after 30 days and
 *     expired comment addresses, one counts-only `EMAIL_COMMENTS_PURGED` per
 *     workspace.
 *
 * The workspaces to visit are found under `runWithoutRls({ reason:
 * 'cross-tenant-sweep' })`, deleted workspaces skipped; each is then handled
 * inside its own context as its system user. Both are idempotent: the queue
 * job ids are per reply and attempt, and the purge is conditional.
 *
 * Written fresh for Islestone, in the shape of `jobs/intake.ts`.
 */
import { buildTenantSystemJobContext } from '../context-system';
import { purgeCommentEmails, sweepCommentEmails } from '../usecases/comment-email';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { logger } from '@/lib/observability/logger';
import { runJob } from '@/lib/observability/job-runner';

/** A sweep over every workspace; bounded far above any deployment. */
const TENANT_SWEEP_TAKE = 100_000;

export interface CommentEmailJobOptions {
    tenantId?: string;
    now?: Date;
}

export interface CommentEmailJobResult {
    tenants: number;
    failedTenants: number;
    count: number;
}

async function tenantsWith(kind: 'pending' | 'any', tenantId: string | undefined) {
    return runWithoutRls({ reason: 'cross-tenant-sweep' }, async (db) => {
        const replies = await db.inboundCommentEmail.findMany({
            where: { ...(tenantId ? { tenantId } : {}), ...(kind === 'pending' ? { status: 'PENDING' as const } : {}), tenant: { deletedAt: null } },
            distinct: ['tenantId'],
            take: TENANT_SWEEP_TAKE,
            select: { tenantId: true },
        });
        // The purge also visits the workspaces holding comment addresses.
        const addresses =
            kind === 'any'
                ? await db.emailCommentAddress.findMany({
                      where: { ...(tenantId ? { tenantId } : {}), tenant: { deletedAt: null } },
                      distinct: ['tenantId'],
                      take: TENANT_SWEEP_TAKE,
                      select: { tenantId: true },
                  })
                : [];
        const ids = [...new Set([...replies, ...addresses].map((r) => r.tenantId))];
        if (ids.length === 0) return [];
        return db.tenant.findMany({ where: { id: { in: ids }, deletedAt: null }, take: ids.length, select: { id: true, slug: true } });
    });
}

export async function processCommentEmailSweep(options: CommentEmailJobOptions = {}): Promise<CommentEmailJobResult> {
    return runJob('comment-email-sweep', async () => {
        const now = options.now ?? new Date();
        const result: CommentEmailJobResult = { tenants: 0, failedTenants: 0, count: 0 };
        for (const tenant of await tenantsWith('pending', options.tenantId)) {
            try {
                const ctx = await buildTenantSystemJobContext({ tenantId: tenant.id, tenantSlug: tenant.slug, job: 'comment-email-sweep' });
                result.count += (await sweepCommentEmails(ctx, now)).requeued;
                result.tenants += 1;
            } catch (err) {
                // One workspace's failure never stops the others; the next run retries it.
                result.failedTenants += 1;
                logger.error('comment email sweep failed for a workspace', { component: 'jobs', tenantId: tenant.id, error: err instanceof Error ? err.message : String(err) });
            }
        }
        logger.info('comment email sweep finished', { component: 'jobs', ...result });
        return result;
    });
}

export async function processCommentEmailPurge(options: CommentEmailJobOptions = {}): Promise<CommentEmailJobResult> {
    return runJob('comment-email-purge', async () => {
        const now = options.now ?? new Date();
        const result: CommentEmailJobResult = { tenants: 0, failedTenants: 0, count: 0 };
        for (const tenant of await tenantsWith('any', options.tenantId)) {
            try {
                const ctx = await buildTenantSystemJobContext({ tenantId: tenant.id, tenantSlug: tenant.slug, job: 'comment-email-purge' });
                const r = await purgeCommentEmails(ctx, now);
                result.count += r.replies + r.addresses;
                result.tenants += 1;
            } catch (err) {
                result.failedTenants += 1;
                logger.error('comment email purge failed for a workspace', { component: 'jobs', tenantId: tenant.id, error: err instanceof Error ? err.message : String(err) });
            }
        }
        logger.info('comment email purge finished', { component: 'jobs', ...result });
        return result;
    });
}
