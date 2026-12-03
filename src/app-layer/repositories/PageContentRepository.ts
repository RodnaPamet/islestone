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
 * Written fresh for Islestone.
 */
import { Prisma } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
import type { RequestContext } from '../types';

type Ctx = Pick<RequestContext, 'tenantId'>;

export interface StoredPageContent {
    /** The encoded Yjs state, base64; `null` while never stored. */
    state: string | null;
    stateBytes: number;
    schemaRevision: number;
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
}

export class PageContentRepository {
    /** The stored state of a page (deleted pages included: the server loads what was stored). */
    static async read(db: PrismaTx, ctx: Ctx, pageId: string): Promise<StoredPageContent | null> {
        return db.pageContent.findFirst({
            where: { pageId, tenantId: ctx.tenantId },
            select: { state: true, stateBytes: true, schemaRevision: true },
        });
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
            select: { contentJson: true, schemaRevision: true, editingSince: true, contributorIds: true, page: { select: { contentUpdatedAt: true } } },
        });
        if (!row) return null;
        return { contentJson: row.contentJson, schemaRevision: row.schemaRevision, editingSince: row.editingSince, contributorIds: row.contributorIds, prevStoreAt: row.page.contentUpdatedAt };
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
}
