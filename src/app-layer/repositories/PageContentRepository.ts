/**
 * A page's content row (sub-phase 4.1b; docs/collaboration.md, "The store
 * path"; ADR 0005 §6.4 and §6.6; ADR 0015 §2; owner decisions 345 and 346).
 *
 * The ONE writer of `PageContent`'s state and projections (the single write
 * seam of ADR 0005 §6.6): `store` is called only by the collaboration
 * server's store path (`storePageContent` in
 * `src/app-layer/usecases/page-collaboration.ts`), and
 * `tests/guards/page-content-write-seam.test.ts` holds that. A page's create
 * writes the row empty (`PageRepository.create`); the purge's cascade deletes
 * it; nothing else touches it.
 *
 * The state is the encoded Yjs update, base64 text (decision 346); the
 * encryption extension encrypts it and both projections on write and
 * decrypts them on read, and the key-rotation sweeps re-wrap them like any
 * manifest field. Every query filters by `tenantId` (RLS also scopes it).
 *
 * From 4.1e the store also keeps the page's version bookkeeping
 * (`editingSince`, `contributorIds`; `docs/pages.md`, "Versions"): `lockForStore`
 * locks the row first and reads what the previous store left, so the
 * versions the store writes (`PageVersionRepository.insert`) are planned
 * from the content they replace.
 *
 * From 4.1f search reads the body's plain-text projection here (never
 * writes it): the rebuild's walk over the pages that hold one
 * (`storedTextPage`, `plainTexts`) and a search's snippets
 * (`searchSnippetTexts`, under the caller's visibility).
 *
 * Written fresh for Islestone.
 */
import { Prisma, type PageKind } from '@prisma/client';

import { projectRowVisibilityWhere, type ProjectVisibility } from '../policies/project-visibility';
import type { PrismaTx } from '@/lib/db-context';
import { SEARCH_ROW_CAP } from '@/lib/search/query';
import type { RequestContext } from '../types';

type Ctx = Pick<RequestContext, 'tenantId'>;

export interface StoredPageContent {
    /** The encoded Yjs state, base64; `null` while never stored. */
    state: string | null;
    stateBytes: number;
    schemaRevision: number;
    /** The page's kind (4.2b): the store path projects a canvas over the canvas schema. */
    kind: PageKind;
}

export interface PageContentWrite {
    /** The encoded Yjs state, base64 (decision 346). */
    state: string;
    stateBytes: number;
    /** The projections, when they validated; `null` keeps the stored ones (never an unvalidated projection). */
    projections: { contentJson: string; plainText: string; schemaRevision: number } | null;
    at: Date;
    /** False: the page's `contentUpdatedAt` is left as it was (a save that changed no content, 4.1e). */
    touchPage?: boolean;
    /** The version bookkeeping after this store (4.1e); absent: left as stored. */
    versioning?: { editingSince: Date | null; contributorIds: string[] };
}

/** What the previous store left, read under the row's lock (4.1e). */
export interface LockedPageContent {
    contentJson: string | null;
    schemaRevision: number;
    editingSince: Date | null;
    contributorIds: string[];
    /** When the previous store was written (`Page.contentUpdatedAt`); `null` before the first. */
    prevStoreAt: Date | null;
    /** The page's kind (4.2b), read under the lock: never changes (`page_kind_immutable`). */
    kind: PageKind;
}

export class PageContentRepository {
    /** The stored state of a page (deleted pages included: the server loads what was stored). */
    static async read(db: PrismaTx, ctx: Ctx, pageId: string): Promise<StoredPageContent | null> {
        const row = await db.pageContent.findFirst({
            where: { pageId, tenantId: ctx.tenantId },
            select: { state: true, stateBytes: true, schemaRevision: true, page: { select: { kind: true } } },
        });
        return row ? { state: row.state, stateBytes: row.stateBytes, schemaRevision: row.schemaRevision, kind: row.page.kind } : null;
    }

    /** The stored projections of a page (4.1e: "Current" in its versions, the export and the print view). */
    static async readProjection(db: PrismaTx, ctx: Ctx, pageId: string): Promise<{ contentJson: string | null; plainText: string | null } | null> {
        return db.pageContent.findFirst({ where: { pageId, tenantId: ctx.tenantId }, select: { contentJson: true, plainText: true } });
    }

    /**
     * Lock the page's content row (`FOR UPDATE`) and read what the previous
     * store left: its content projection (decrypted by the extension), the
     * version bookkeeping and when it was written. `null` when the page is gone.
     * The store path calls it first, so two stores of a page never plan
     * versions from the same content.
     */
    static async lockForStore(db: PrismaTx, ctx: Ctx, pageId: string): Promise<LockedPageContent | null> {
        const locked = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            SELECT c."id" FROM "PageContent" c
            WHERE c."tenantId" = ${ctx.tenantId} AND c."pageId" = ${pageId}
            FOR UPDATE`);
        if (locked.length === 0) return null;
        const row = await db.pageContent.findFirst({
            where: { pageId, tenantId: ctx.tenantId },
            select: { contentJson: true, schemaRevision: true, editingSince: true, contributorIds: true, page: { select: { contentUpdatedAt: true, kind: true } } },
        });
        if (!row) return null;
        return {
            contentJson: row.contentJson,
            schemaRevision: row.schemaRevision,
            editingSince: row.editingSince,
            contributorIds: row.contributorIds,
            prevStoreAt: row.page.contentUpdatedAt,
            kind: row.page.kind,
        };
    }

    /**
     * Write a store: the state, its size and, when given, the projections
     * and their revision; and stamp the page's `contentUpdatedAt`. Returns
     * `false` when the page is gone (purged under an open document).
     */
    static async store(db: PrismaTx, ctx: Ctx, pageId: string, write: PageContentWrite): Promise<boolean> {
        const changed = await db.pageContent.updateMany({
            where: { pageId, tenantId: ctx.tenantId },
            data: {
                state: write.state,
                stateBytes: write.stateBytes,
                ...(write.versioning ? { editingSince: write.versioning.editingSince, contributorIds: write.versioning.contributorIds } : {}),
                ...(write.projections
                    ? {
                          contentJson: write.projections.contentJson,
                          plainText: write.projections.plainText,
                          schemaRevision: write.projections.schemaRevision,
                      }
                    : {}),
            },
        });
        if (changed.count === 0) return false;
        if (write.touchPage === false) return true;
        await db.page.updateMany({ where: { id: pageId, tenantId: ctx.tenantId }, data: { contentUpdatedAt: write.at } });
        return true;
    }

    // ── Search (4.1f): reads of the body's projection, never a write ─────

    /**
     * One page of the search rebuild's walk: the next `size` pages after
     * `afterPageId` (in id order) whose content holds a plain-text projection,
     * deleted pages included (a restore needs no rebuild), and the cursor of
     * the next page (null when the walk is over). Ids only. Text pages only:
     * a canvas's text joins search with 4.2d (ADR 0016's amendment of ADR 0008).
     *
     * The page's kind is a correlated scalar subquery on the page's own key,
     * never a join or `EXISTS` (the pattern of issue #146). Through Prisma's
     * join the kind arrived as a bound parameter cast to the enum, which the
     * planner cannot match to the column's statistics, so it guessed one row
     * in n_distinct: every page while the workspace held text pages only,
     * half of them once it held a canvas. At half it costed a hash join over
     * every page and a sequential scan of the content, sorted, below walking
     * `PageContent_tenantId_pageId_idx` (CI, after the latency harness wrote
     * its canvas). A scalar subquery is never pulled up, so the content rows
     * are read on that index whatever the statistics say, each row's page
     * probed by its primary key. The subquery is the whole condition (it
     * answers the boolean), not compared with a value: the planner gives a
     * subquery clause one half, so while more than twice `size` rows remain
     * it walks the index in key order and stops at `size` (a page reads its
     * own rows, as issue #79 asks), where `(SELECT kind) = 'TEXT'` took the
     * default equality's 0.5 % and read and sorted every remaining row. The
     * answer is the same: a content row always has its page (the composite
     * key), whose kind is one value.
     */
    static async storedTextPage(db: PrismaTx, ctx: Ctx, afterPageId: string | null, size: number): Promise<{ ids: string[]; next: string | null }> {
        const rows = await db.$queryRaw<Array<{ pageId: string }>>(Prisma.sql`
            SELECT c."pageId"
              FROM "PageContent" c
             WHERE c."tenantId" = ${ctx.tenantId}
               AND c."plainText" IS NOT NULL
               ${afterPageId === null ? Prisma.empty : Prisma.sql`AND c."pageId" > ${afterPageId}`}
               AND (SELECT p."kind" = 'TEXT' FROM "Page" p WHERE p."id" = c."pageId" AND p."tenantId" = c."tenantId")
             ORDER BY c."pageId" ASC
             LIMIT ${size}`);
        const ids = rows.map((r) => r.pageId);
        return { ids, next: ids.length === size ? ids[ids.length - 1]! : null };
    }

    /**
     * The decrypted plain-text projections of `pageIds` (deleted pages
     * included), by page id: the search rebuild's source, fed only to the
     * search seam, never to a person. At most `pageIds.length`.
     */
    static async plainTexts(db: PrismaTx, ctx: Ctx, pageIds: readonly string[]): Promise<Map<string, string | null>> {
        if (pageIds.length === 0) return new Map();
        const rows = await db.pageContent.findMany({
            where: { tenantId: ctx.tenantId, pageId: { in: [...pageIds] } },
            take: pageIds.length,
            select: { pageId: true, plainText: true },
        });
        return new Map(rows.map((r) => [r.pageId, r.plainText] as const));
    }

    /**
     * The texts a search's body snippets are built from: the plain-text
     * projections of the live pages among `pageIds` in a tree the caller
     * reads (a workspace page, or one of a live, unarchived, visible project:
     * `PageRepository.findSearchRows`' predicate), by page id; decrypted by
     * the client, never stored.
     */
    static async searchSnippetTexts(db: PrismaTx, ctx: Ctx, v: ProjectVisibility, pageIds: readonly string[]): Promise<Map<string, string>> {
        if (pageIds.length === 0) return new Map();
        const rows = await db.pageContent.findMany({
            where: {
                tenantId: ctx.tenantId,
                pageId: { in: [...pageIds] },
                page: { deletedAt: null, OR: [{ projectId: null }, { project: projectRowVisibilityWhere(v) }] },
            },
            take: SEARCH_ROW_CAP,
            select: { pageId: true, plainText: true },
        });
        return new Map(rows.flatMap((r) => (r.plainText ? [[r.pageId, r.plainText] as const] : [])));
    }
}
