/**
 * Nightly job: thin the automatic page versions of every live workspace that
 * holds some the rule may delete (sub-phase 4.1e; docs/pages.md, "Versions";
 * owner decisions 348, 349 and 362), as each workspace's system user. Every
 * automatic version for 7 days, then the last of each day to 90 days, then
 * the last of each week, at most 500 a page; saved and before-restore
 * versions are kept. Idempotent: a second run the same day deletes nothing.
 *
 * Written fresh for Islestone (the shape of `page-purge.ts`).
 */
import { buildTenantSystemJobContext } from '../context-system';
import { PageVersionRepository } from '../repositories/PageVersionRepository';
import { compactWorkspacePageVersions } from '../usecases/page-version-compaction';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { logger } from '@/lib/observability/logger';
import { runJob } from '@/lib/observability/job-runner';

export interface PageVersionCompactionOptions {
    tenantId?: string;
    now?: Date;
}

export interface PageVersionCompactionJobResult {
    tenants: number;
    pages: number;
    versions: number;
}

export async function processPageVersionCompaction(options: PageVersionCompactionOptions = {}): Promise<PageVersionCompactionJobResult> {
    return runJob('page-version-compaction', async () => {
        const now = options.now ?? new Date();
        const tenantIds = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) => PageVersionRepository.workspacesWithAutomatic(db, options.tenantId));
        const result: PageVersionCompactionJobResult = { tenants: 0, pages: 0, versions: 0 };
        for (const tenantId of tenantIds) {
            const ctx = await buildTenantSystemJobContext({ tenantId, job: 'page-version-compaction' });
            const r = await compactWorkspacePageVersions(ctx, now);
            result.tenants += 1;
            result.pages += r.pages;
            result.versions += r.versions;
        }
        logger.info('page version compaction finished', { component: 'jobs', ...result });
        return result;
    });
}
