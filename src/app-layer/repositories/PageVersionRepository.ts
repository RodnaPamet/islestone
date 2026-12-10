/**
 * A page's versions (sub-phase 4.1e; docs/pages.md, "Versions"; ADR 0015 §4;
 * owner decisions 348 and 349).
 *
 * The ONE writer of `PageVersion` (`tests/guards/page-version-write-seam.test.ts`):
 * `insert` is called only by the collaboration server's store path
 * (`storePageContent`), in the store's own transaction under the content
 * row's lock, and `deleteAutomatic` only by the compaction
 * (`compactPageVersions`). A version is write-once (the trigger
 * `page_version_write_once` refuses every change but the key rotations'
 * re-wrap, and every delete but an automatic version's or a cascade's).
 * `contentJson` is in the encryption manifest: the extension encrypts it on
 * insert and decrypts it on read. Every query filters by `tenantId`.
 *
 * Written fresh for Islestone.
 */
import { Prisma, type PageVersionOrigin } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
import type { RequestContext } from '../types';

type Ctx = Pick<RequestContext, 'tenantId'>;

/** A page's version list shows at most this many, newest first. */
export const PAGE_VERSIONS_TAKE = 200;
/** A compaction pass reads at most this many automatic versions of one page. */
export const PAGE_VERSIONS_COMPACT_READ = 2_000;

export interface PageVersionMeta {
    id: string;
    number: number;
    origin: PageVersionOrigin;
    name: string | null;
    schemaRevision: number;
    createdByUserId: string | null;
    contributorIds: string[];
    createdAt: Date;
}

const META = {
    id: true,
    number: true,
    origin: true,
    name: true,
    schemaRevision: true,
    createdByUserId: true,
    contributorIds: true,
    createdAt: true,
} as const;

export interface PageVersionInsert {
    origin: PageVersionOrigin;
    contentJson: string;
    /** A canvas version's Yjs state, base64 (4.2d, decision 395); `null` on a text page's. */
    state: string | null;
    schemaRevision: number;
    name: string | null;
    createdByUserId: string | null;
    contributorIds: string[];
    createdAt: Date;
}

export class PageVersionRepository {
    /** The newest version of a page (its content and time), for the store's plan. */
    static async newest(db: PrismaTx, ctx: Ctx, pageId: string): Promise<{ number: number; contentJson: string; createdAt: Date } | null> {
        return db.pageVersion.findFirst({
            where: { tenantId: ctx.tenantId, pageId },
            orderBy: { number: 'desc' },
            select: { number: true, contentJson: true, createdAt: true },
        });
    }

    /**
     * Insert the store's planned versions, numbered after the newest (the
     * caller holds the content row's lock, so the numbers are its alone).
     */
    static async insert(db: PrismaTx, ctx: Ctx, pageId: string, after: number, versions: readonly PageVersionInsert[]): Promise<Array<{ id: string; number: number }>> {
        const out: Array<{ id: string; number: number }> = [];
        let number = after;
        for (const v of versions) {
            number += 1;
            // guardrail-allow: n+1 — at most three versions a store, each needing its own encrypted write.
            const row = await db.pageVersion.create({
                data: {
                    tenantId: ctx.tenantId,
                    pageId,
                    number,
                    origin: v.origin,
                    name: v.name,
                    contentJson: v.contentJson,
                    state: v.state,
                    schemaRevision: v.schemaRevision,
                    createdByUserId: v.createdByUserId,
                    contributorIds: v.contributorIds,
                    createdAt: v.createdAt,
                },
                select: { id: true, number: true },
            });
            out.push(row);
        }
        return out;
    }

    /** A page's versions, newest first, without their content. */
    static async list(db: PrismaTx, ctx: Ctx, pageId: string, take = PAGE_VERSIONS_TAKE): Promise<PageVersionMeta[]> {
        return db.pageVersion.findMany({
            where: { tenantId: ctx.tenantId, pageId },
            orderBy: { number: 'desc' },
            take,
            select: META,
        });
    }

    /** How many versions a page holds. */
    static async count(db: PrismaTx, ctx: Ctx, pageId: string): Promise<number> {
        return db.pageVersion.count({ where: { tenantId: ctx.tenantId, pageId } });
    }

    /**
     * One version of a canvas, with its content and its Yjs state (4.2d): what
     * a restore applies. The state is `null` on a version written without one.
     */
    static async getWithState(db: PrismaTx, ctx: Ctx, pageId: string, versionId: string): Promise<(PageVersionMeta & { contentJson: string; state: string | null }) | null> {
        return db.pageVersion.findFirst({
            where: { tenantId: ctx.tenantId, pageId, id: versionId },
            select: { ...META, contentJson: true, state: true },
        });
    }

    /** One version of a page, with its content. */
    static async get(db: PrismaTx, ctx: Ctx, pageId: string, versionId: string): Promise<(PageVersionMeta & { contentJson: string }) | null> {
        return db.pageVersion.findFirst({
            where: { tenantId: ctx.tenantId, pageId, id: versionId },
            select: { ...META, contentJson: true },
        });
    }

    /**
     * Pages of the workspace whose automatic versions the compaction may thin:
     * more than one older than `olderThan`, or more than `cap` in all. A
     * keyset walk by page id, at most `take` a call.
     */
    static async compactionCandidates(
        db: PrismaTx,
        ctx: Ctx,
        input: { olderThan: Date; cap: number; afterPageId: string | null; take: number },
    ): Promise<string[]> {
        const rows = await db.$queryRaw<Array<{ pageId: string }>>(Prisma.sql`
            SELECT v."pageId" FROM "PageVersion" v
            WHERE v."tenantId" = ${ctx.tenantId} AND v."origin" = 'AUTOMATIC'
              ${input.afterPageId ? Prisma.sql`AND v."pageId" > ${input.afterPageId}` : Prisma.empty}
            GROUP BY v."pageId"
            HAVING COUNT(*) FILTER (WHERE v."createdAt" < ${input.olderThan}) > 1 OR COUNT(*) > ${input.cap}
            ORDER BY v."pageId"
            LIMIT ${input.take}`);
        return rows.map((r) => r.pageId);
    }

    /**
     * The live workspaces holding automatic versions, for the compaction's
     * sweep (the caller runs it under the `cross-tenant-sweep` bypass; ids
     * only). `only` narrows it to one workspace.
     */
    static async workspacesWithAutomatic(db: PrismaTx, only?: string): Promise<string[]> {
        const rows = await db.pageVersion.groupBy({
            by: ['tenantId'],
            where: { origin: 'AUTOMATIC', tenant: { deletedAt: null }, ...(only ? { tenantId: only } : {}) },
        });
        return rows.map((r) => r.tenantId).sort();
    }

    /** A page's automatic versions (no content), newest first, bounded. */
    static async automaticOf(db: PrismaTx, ctx: Ctx, pageId: string): Promise<Array<{ id: string; number: number; createdAt: Date }>> {
        return db.pageVersion.findMany({
            where: { tenantId: ctx.tenantId, pageId, origin: 'AUTOMATIC' },
            orderBy: { number: 'desc' },
            take: PAGE_VERSIONS_COMPACT_READ,
            select: { id: true, number: true, createdAt: true },
        });
    }

    /** Delete these automatic versions of the page (never a saved or before-restore one). */
    static async deleteAutomatic(db: PrismaTx, ctx: Ctx, pageId: string, ids: readonly string[]): Promise<number> {
        if (ids.length === 0) return 0;
        const r = await db.pageVersion.deleteMany({ where: { tenantId: ctx.tenantId, pageId, origin: 'AUTOMATIC', id: { in: [...ids] } } });
        return r.count;
    }
}
