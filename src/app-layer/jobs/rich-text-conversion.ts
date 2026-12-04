/**
 * The `rich-text-conversion` job (sub-phase 4.1g; docs/porting/maps/4.1.md,
 * "Converting what exists"; docs/jobs.md; owner decisions 370 and 373).
 *
 * Nightly (03:50 UTC): every live workspace that still holds a description,
 * an item comment or an item-template description with text and no document
 * is converted as its system user (`convertItemTexts`). A workspace with
 * nothing left is not visited, so once every workspace is converted the job
 * reads three partial indexes and does nothing.
 *
 * On demand (`requestRichTextConversion`, an admin's POST): one workspace, AS
 * the admin who asked, re-resolved when it runs: an admin who left or lost
 * `admin.manage` is a refusal, never a fallback to the system user
 * (`NonRetryableJobError`).
 *
 * Written fresh for Islestone.
 */
import { buildTenantSystemJobContext, resolveMemberContext } from '../context-system';
import { mayManageWorkConfig } from '../policies/work-config.policies';
import { convertItemTexts } from '../usecases/item-text-conversion';
import { NonRetryableJobError } from './non-retryable';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { logger } from '@/lib/observability/logger';
import { runJob } from '@/lib/observability/job-runner';

const TENANT_SWEEP_TAKE = 100_000;

export interface RichTextConversionOptions {
    tenantId?: string;
    requestedByUserId?: string;
}

export interface RichTextConversionJobResult {
    tenants: number;
    failedTenants: number;
    descriptions: number;
    comments: number;
    templates: number;
}

/** The live workspaces that still hold text with no document (one, when named). */
async function tenantsToConvert(tenantId: string | undefined) {
    return runWithoutRls({ reason: 'cross-tenant-sweep' }, async (db) => {
        const scope = tenantId ? { tenantId } : {};
        const [items, comments, templates] = await Promise.all([
            db.workItem.findMany({ where: { ...scope, descriptionJson: null, description: { not: null } }, distinct: ['tenantId'], take: TENANT_SWEEP_TAKE, select: { tenantId: true } }),
            db.comment.findMany({ where: { ...scope, bodyJson: null, workItemId: { not: null } }, distinct: ['tenantId'], take: TENANT_SWEEP_TAKE, select: { tenantId: true } }),
            db.workItemTemplate.findMany({ where: { ...scope, descriptionJson: null, description: { not: null } }, distinct: ['tenantId'], take: TENANT_SWEEP_TAKE, select: { tenantId: true } }),
        ]);
        const ids = [...new Set([...items, ...comments, ...templates].map((r) => r.tenantId))];
        if (ids.length === 0) return [];
        return db.tenant.findMany({
            where: { id: { in: ids }, deletedAt: null },
            orderBy: { id: 'asc' },
            take: TENANT_SWEEP_TAKE,
            select: { id: true, slug: true },
        });
    });
}

export async function processRichTextConversion(options: RichTextConversionOptions = {}): Promise<RichTextConversionJobResult> {
    return runJob('rich-text-conversion', async () => {
        const result: RichTextConversionJobResult = { tenants: 0, failedTenants: 0, descriptions: 0, comments: 0, templates: 0 };

        if (options.requestedByUserId) {
            // An admin's request: one workspace, as them, or nothing.
            if (!options.tenantId) throw new NonRetryableJobError('rich-text-conversion: a requested conversion names its workspace', 'terminal');
            const ctx = await resolveMemberContext({ tenantId: options.tenantId, userId: options.requestedByUserId, job: 'rich-text-conversion' });
            if (!ctx || !mayManageWorkConfig(ctx)) {
                logger.warn('rich text conversion refused: the admin who asked no longer resolves', { component: 'jobs', tenantId: options.tenantId });
                throw new NonRetryableJobError('rich-text-conversion: the requesting admin is no longer an active member holding admin.manage', 'terminal');
            }
            const r = await convertItemTexts(ctx, { requested: true });
            return { ...result, tenants: 1, descriptions: r.descriptions, comments: r.comments, templates: r.templates };
        }

        for (const tenant of await tenantsToConvert(options.tenantId)) {
            try {
                const ctx = await buildTenantSystemJobContext({ tenantId: tenant.id, tenantSlug: tenant.slug, job: 'rich-text-conversion' });
                // guardrail-allow: n+1 — one workspace at a time, each in its own bounded transactions.
                const r = await convertItemTexts(ctx);
                result.tenants += 1;
                result.descriptions += r.descriptions;
                result.comments += r.comments;
                result.templates += r.templates;
            } catch (err) {
                result.failedTenants += 1;
                logger.error('rich text conversion failed for a workspace', {
                    component: 'jobs',
                    tenantId: tenant.id,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }
        logger.info('rich text conversion finished', { component: 'jobs', ...result });
        return result;
    });
}
