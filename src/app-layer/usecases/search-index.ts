/**
 * Rebuilding a workspace's search vectors (sub-phase 2.7f; ADR 0008 D1,
 * "Rebuild"; docs/search.md).
 *
 * `rebuildSearchIndex` reads every source whose vector is missing or built at
 * an older revision (`SEARCH_VECTOR_REVISION`), or every source when forced,
 * through the decrypting client, and rewrites its row with
 * `SearchVectorRepository.replaceForSource`, the seam every write uses. It is
 * the backfill on first deploy and the rebuild after a change to the
 * configuration, its dictionary or `searchableText` (a revision bump, never a
 * data migration). It walks each kind of source in id order, one page of
 * `REBUILD_PAGE_SIZE` sources at a time, each in its own transaction, and
 * rewrites the page's stale ones: a page reads only its own rows (issue #79),
 * so a run is linear in the workspace, and a source that yields no vector (a
 * description of mention tokens only) is passed, not re-read for ever. A run
 * writes at most `MAX_PAGES` pages' worth of sources of each kind; the next
 * night continues where the revision says. From 4.1f it walks page bodies
 * and page comments too (`PageSearchVectorRepository`, decision 347), the
 * same way, and from 4.4b listed attachments' names (decision 452), the same
 * way.
 *
 * `requestSearchIndexRebuild` is an admin's on-demand forced rebuild of their
 * own workspace (`admin.manage`), audited, run by the job as that admin,
 * re-resolved when it runs.
 *
 * Written fresh for Islestone.
 */
import { assertCanManageWorkConfig } from '../policies/work-config.policies';
import { logEvent } from '../events/audit';
import { PageContentRepository } from '../repositories/PageContentRepository';
import { PageSearchVectorRepository } from '../repositories/PageSearchVectorRepository';
import { REBUILD_PAGE_SIZE, SearchVectorRepository } from '../repositories/SearchVectorRepository';
import type { RequestContext } from '../types';
import { enqueue } from '../jobs/queue';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { SEARCH_VECTOR_REVISION } from '@/lib/search/configuration';

/** Pages' worth of sources of each kind one run writes per workspace (500 sources a page). */
export const MAX_PAGES = 200;

/** The most sources of each kind one run writes per workspace. */
const MAX_WRITES = MAX_PAGES * REBUILD_PAGE_SIZE;

export interface SearchIndexRebuildResult {
    descriptions: number;
    comments: number;
    /** Page bodies (4.1f, decision 347). */
    pageBodies: number;
    /** Live page comments (4.1f). */
    pageComments: number;
    /** Listed attachments' names on items and item comments (4.4b, decision 452). */
    attachmentNames: number;
    /** Vectors of deleted comments removed (items' and pages'). */
    removed: number;
    /** False when a kind stopped at its write cap (the next run continues). */
    complete: boolean;
}

/**
 * Walk one kind of source to its end or its write cap: each step reads one
 * bounded page in its own transaction and rewrites the page's stale sources.
 * Returns the sources written and whether the walk ended.
 */
async function walkKind(
    ctx: RequestContext,
    step: (db: PrismaTx, cursor: string | null) => Promise<{ written: number; next: string | null }>,
): Promise<{ written: number; ended: boolean }> {
    let written = 0;
    let cursor: string | null = null;
    for (;;) {
        if (written >= MAX_WRITES) return { written, ended: false };
        const at: string | null = cursor;
        // guardrail-allow: n+1 — one transaction per bounded page of the keyset walk.
        const page: { written: number; next: string | null } = await runInTenantContext(ctx, (db) => step(db, at));
        written += page.written;
        cursor = page.next;
        if (cursor === null) return { written, ended: true };
    }
}

export async function rebuildSearchIndex(ctx: RequestContext, opts: { force?: boolean } = {}): Promise<SearchIndexRebuildResult> {
    const force = opts.force === true;
    // The text did not change: every row keeps its time (decision 250's walk).
    const keep = { keepTime: true } as const;

    const descriptions = await walkKind(ctx, async (db, cursor) => {
        const page = await SearchVectorRepository.staleDescriptionPage(db, ctx, cursor, { force });
        const texts = await SearchVectorRepository.descriptionTexts(db, ctx, page.ids);
        for (const id of page.ids) {
            // guardrail-allow: n+1 — one write per source of a bounded page (REBUILD_PAGE_SIZE).
            await SearchVectorRepository.replaceForSource(db, ctx, { workItemId: id, commentId: null }, texts.get(id) ?? null, keep);
        }
        return { written: page.ids.length, next: page.next };
    });

    const comments = await walkKind(ctx, async (db, cursor) => {
        const page = await SearchVectorRepository.staleCommentPage(db, ctx, cursor, { force });
        const rows = await SearchVectorRepository.commentTexts(db, ctx, page.ids);
        for (const row of rows) {
            // guardrail-allow: n+1 — one write per source of a bounded page (REBUILD_PAGE_SIZE).
            await SearchVectorRepository.replaceForSource(db, ctx, { workItemId: row.workItemId, commentId: row.id }, row.body, keep);
        }
        return { written: rows.length, next: page.next };
    });

    // Pages (4.1f, decision 347): bodies from `PageContent.plainText`, live
    // page comments from their plain-text projection, the same walk.
    const pageBodies = await walkKind(ctx, async (db, cursor) => {
        const page = await PageContentRepository.storedBodyPage(db, ctx, cursor, REBUILD_PAGE_SIZE);
        const stale = await PageSearchVectorRepository.staleBodies(db, ctx, page.ids, { force });
        const texts = await PageContentRepository.plainTexts(db, ctx, stale);
        for (const id of stale) {
            // guardrail-allow: n+1 — one write per source of a bounded page (REBUILD_PAGE_SIZE).
            await PageSearchVectorRepository.replaceForSource(db, ctx, { pageId: id, commentId: null }, texts.get(id) ?? null, keep);
        }
        return { written: stale.length, next: page.next };
    });

    const pageComments = await walkKind(ctx, async (db, cursor) => {
        const page = await PageSearchVectorRepository.staleCommentPage(db, ctx, cursor, { force });
        const rows = await PageSearchVectorRepository.commentTexts(db, ctx, page.ids);
        for (const row of rows) {
            // guardrail-allow: n+1 — one write per source of a bounded page (REBUILD_PAGE_SIZE).
            await PageSearchVectorRepository.replaceForSource(db, ctx, { pageId: row.pageId, commentId: row.id }, row.body, keep);
        }
        return { written: rows.length, next: page.next };
    });

    // Attachments' names (4.4b, decision 452): listed attachments of items and
    // item comments, the same walk; their names read through the decrypting client.
    const attachmentNames = await walkKind(ctx, async (db, cursor) => {
        const page = await SearchVectorRepository.staleAttachmentPage(db, ctx, cursor, { force });
        const rows = await SearchVectorRepository.attachmentNameTexts(db, ctx, page.ids);
        for (const row of rows) {
            // guardrail-allow: n+1 — one write per source of a bounded page (REBUILD_PAGE_SIZE).
            await SearchVectorRepository.replaceForSource(
                db,
                ctx,
                { kind: 'attachmentName', attachmentId: row.id, workItemId: row.workItemId, pageId: row.pageId, commentId: row.commentId },
                row.fileName,
                keep,
            );
        }
        return { written: rows.length, next: page.next };
    });

    const removed = await runInTenantContext(ctx, async (db) =>
        (await SearchVectorRepository.removeDeletedCommentRows(db, ctx)) + (await PageSearchVectorRepository.removeDeletedCommentRows(db, ctx)),
    );

    const result: SearchIndexRebuildResult = {
        descriptions: descriptions.written,
        comments: comments.written,
        pageBodies: pageBodies.written,
        pageComments: pageComments.written,
        attachmentNames: attachmentNames.written,
        removed,
        complete: descriptions.ended && comments.ended && pageBodies.ended && pageComments.ended && attachmentNames.ended,
    };

    if (result.descriptions + result.comments + result.pageBodies + result.pageComments + result.attachmentNames + result.removed > 0 || force) {
        // Counts only: never a word of the text.
        await runInTenantContext(ctx, (db) =>
            logEvent(db, ctx, {
                action: 'SEARCH_INDEX_REBUILT',
                entityType: 'SearchVector',
                entityId: ctx.tenantId,
                details: `Rebuilt ${result.descriptions} description, ${result.comments} comment, ${result.pageBodies} page, ${result.pageComments} page comment and ${result.attachmentNames} file name search vector(s)`,
                detailsJson: {
                    category: 'custom',
                    event: 'search_index_rebuilt',
                    revision: SEARCH_VECTOR_REVISION,
                    force,
                    descriptions: result.descriptions,
                    comments: result.comments,
                    pageBodies: result.pageBodies,
                    pageComments: result.pageComments,
                    attachmentNames: result.attachmentNames,
                    removed: result.removed,
                    complete: result.complete,
                },
            }),
        );
    }
    return result;
}

/**
 * An admin asks for a forced rebuild of their workspace (`POST
 * /api/t/:slug/admin/search-index/rebuild`, `admin.manage`). Audited here;
 * the job re-resolves the admin when it runs and refuses if they are gone.
 */
export async function requestSearchIndexRebuild(ctx: RequestContext): Promise<{ queued: true; jobId: string | null }> {
    assertCanManageWorkConfig(ctx);
    await runInTenantContext(ctx, (db) =>
        logEvent(db, ctx, {
            action: 'SEARCH_INDEX_REBUILD_REQUESTED',
            entityType: 'SearchVector',
            entityId: ctx.tenantId,
            details: 'Requested a rebuild of the workspace\'s search index',
            detailsJson: { category: 'custom', event: 'search_index_rebuild_requested', revision: SEARCH_VECTOR_REVISION },
        }),
    );
    const job = await enqueue('search-index-rebuild', { tenantId: ctx.tenantId, force: true, requestedByUserId: ctx.userId });
    return { queued: true, jobId: job.id ?? null };
}
