/**
 * Thin a workspace's automatic page versions (sub-phase 4.1e;
 * docs/pages.md, "Versions"; owner decisions 348 and 349, the cap of 362).
 *
 * As the workspace's system user: the pages holding automatic versions the
 * rule may thin (`PageVersionRepository.compactionCandidates`, a keyset walk
 * by page id), then per page, in its own transaction, its automatic versions
 * read without their content, the ones `automaticVersionsToDelete` names
 * deleted (`deleteAutomatic`, which names the origin in its own `where`, so
 * a saved or before-restore version is never touched; the trigger
 * `page_version_write_once` refuses those deletes anyway). The newest
 * automatic version is always kept (it leads its own day or week), so a
 * store's numbering, planned from the newest version, never races a delete.
 * One counts-only `PAGE_VERSIONS_COMPACTED` per workspace; never a title or
 * a version's content.
 *
 * Written fresh for Islestone (the shape of `page-purge.ts`).
 */
import { automaticVersionsToDelete, PAGE_VERSION_AUTOMATIC_CAP, PAGE_VERSION_KEEP_ALL_DAYS } from '../domain/page-version';
import { logEvent } from '../events/audit';
import { PageVersionRepository } from '../repositories/PageVersionRepository';
import type { RequestContext } from '../types';
import { runInTenantContext } from '@/lib/db-context';

/** Candidate pages read per call, and the most one run thins per workspace. */
export const PAGE_VERSION_COMPACTION_BATCH = 200;
export const PAGE_VERSION_COMPACTION_PAGES_PER_RUN = 5_000;

export interface PageVersionCompactionResult {
    pages: number;
    versions: number;
}

export async function compactWorkspacePageVersions(ctx: RequestContext, now: Date): Promise<PageVersionCompactionResult> {
    const out: PageVersionCompactionResult = { pages: 0, versions: 0 };
    const olderThan = new Date(now.getTime() - PAGE_VERSION_KEEP_ALL_DAYS * 86_400_000);
    let after: string | null = null;
    let seen = 0;
    while (seen < PAGE_VERSION_COMPACTION_PAGES_PER_RUN) {
        const cursor: string | null = after;
        // guardrail-allow: n+1 — a keyset walk: one bounded read of candidate pages per batch.
        const batch: string[] = await runInTenantContext(ctx, (db) =>
            PageVersionRepository.compactionCandidates(db, ctx, {
                olderThan,
                cap: PAGE_VERSION_AUTOMATIC_CAP,
                afterPageId: cursor,
                take: Math.min(PAGE_VERSION_COMPACTION_BATCH, PAGE_VERSION_COMPACTION_PAGES_PER_RUN - seen),
            }),
        );
        if (batch.length === 0) break;
        for (const pageId of batch) {
            // guardrail-allow: n+1 — one page per transaction, bounded by the batch.
            const deleted = await runInTenantContext(ctx, async (db) => {
                const versions = await PageVersionRepository.automaticOf(db, ctx, pageId);
                return PageVersionRepository.deleteAutomatic(db, ctx, pageId, automaticVersionsToDelete(versions, now));
            });
            if (deleted > 0) {
                out.pages += 1;
                out.versions += deleted;
            }
        }
        seen += batch.length;
        after = batch[batch.length - 1] ?? null;
        if (batch.length < PAGE_VERSION_COMPACTION_BATCH) break;
    }
    if (out.versions > 0) {
        await runInTenantContext(ctx, (db) =>
            logEvent(db, ctx, {
                action: 'PAGE_VERSIONS_COMPACTED',
                entityType: 'Tenant',
                entityId: ctx.tenantId,
                details: `Removed ${out.versions} automatic page version(s) from ${out.pages} page(s)`,
                detailsJson: {
                    category: 'data_lifecycle',
                    operation: 'purged',
                    recordCount: out.versions,
                    model: 'PageVersion',
                    reason: 'automatic versions thinned',
                },
                metadata: { ...out },
            }),
        );
    }
    return out;
}
