/**
 * `SearchVector` rows (sub-phase 2.7f; ADR 0008 D1, option C; owner decisions
 * 124 and 126; docs/search.md): the full-text vectors of work-item
 * descriptions and comments.
 *
 * THE ONE SEAM. This is the only module that issues SQL against the table
 * (`tests/guards/search-vector-write-seam.test.ts`). A vector is written by
 * the usecase that holds the plaintext, in the transaction that writes the
 * encrypted text, through `replaceForSource`; the nightly and on-demand
 * `search-index-rebuild` job uses the same method. The plaintext crosses to
 * PostgreSQL only as a bind parameter of `to_tsvector('islestone_bg_en', $1)`
 * and is never logged. The configuration is spelled as a literal in the SQL
 * text, never a parameter (`tests/guards/search-configuration-literal.test.ts`):
 * a planner matches an expression index only on a constant.
 *
 * The match (`matchItems`) is the SECURITY DEFINER function
 * `search_item_contents` (owner decision 245, issue #78; migration
 * `20261214120000_search_definer_functions`; docs/search.md, "The search
 * functions"): under row-level security `@@` could not be an index condition,
 * so the function, which reads the workspace from `app.tenant_id` itself,
 * filters the workspace, the item's and a comment's `deletedAt`, the
 * configuration and project visibility in its own `WHERE`, and returns ids
 * and ranks only. Since owner decision 250 (issue #89, migration
 * `20261217120000_search_recent_candidates`) it ranks a bounded candidate
 * set: at most {@link CONTENT_CANDIDATE_BOUND} matching vectors, walked most
 * recently updated first on `SearchVector_search_recent`, and says when the
 * bound cut the matches (`bounded`). This module is its only caller
 * (`tests/guards/search-vector-write-seam.test.ts`). The rebuild's reads stay
 * plain SQL under row-level security, in pages bounded to their own rows.
 *
 * Written fresh for Islestone.
 */
import { randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';

import { projectVisibilityArgs, type ProjectVisibility } from '../policies/project-visibility';
import type { RequestContext } from '../types';
import type { PrismaTx } from '@/lib/db-context';
import { SEARCH_VECTOR_REVISION, fileNameSearchText, searchableText } from '@/lib/search/configuration';

/** One indexed text: a comment, or the item's description (`commentId` null). */
export interface SearchVectorTextSource {
    workItemId: string;
    commentId: string | null;
}

/**
 * A listed attachment's name (sub-phase 4.4b, decision 452): its own row in
 * `AttachmentSearchVector`, the parent's ids copied for the read's
 * visibility join. The text is the decrypted name, vectorised through
 * `fileNameSearchText`.
 */
export interface AttachmentNameSource {
    kind: 'attachmentName';
    attachmentId: string;
    /** The item (its own attachment, or its comment's); `null` for a page's (4.4c). */
    workItemId: string | null;
    /** The page (its own attachment, or its comment's); `null` for an item's. Exactly one of the two is set. */
    pageId: string | null;
    commentId: string | null;
}

/** One page matched through an attachment's name: its best attachment (4.4c). */
export interface PageAttachmentNameMatch {
    attachmentId: string;
    pageId: string;
    /** The page comment the attachment belongs to; `null`: the page's own. */
    commentId: string | null;
    rank: number;
}

export interface PageAttachmentNameMatches {
    matches: PageAttachmentNameMatch[];
    bounded: boolean;
}

/** One indexed source. */
export type SearchVectorSource = SearchVectorTextSource | AttachmentNameSource;

/** One item matched through an attachment's name: its best attachment (4.4b). */
export interface AttachmentNameMatch {
    attachmentId: string;
    workItemId: string;
    /** The comment the attachment belongs to; `null`: the item's own. */
    commentId: string | null;
    rank: number;
}

export interface AttachmentNameMatches {
    matches: AttachmentNameMatch[];
    /** More live, visible name vectors matched than {@link CONTENT_CANDIDATE_BOUND}. */
    bounded: boolean;
}

function isAttachmentName(source: SearchVectorSource): source is AttachmentNameSource {
    return 'kind' in source && source.kind === 'attachmentName';
}

/** One matched item: its best-ranked source. */
export interface SearchVectorMatch {
    workItemId: string;
    /** `null`: the description matched best; otherwise that comment. */
    commentId: string | null;
    rank: number;
}

/** The matched items of one read, and whether the candidate bound cut the matches (decision 250). */
export interface SearchVectorMatches {
    matches: SearchVectorMatch[];
    /**
     * More live, visible vectors matched than {@link CONTENT_CANDIDATE_BOUND}:
     * the matches were ranked among the most recently written ones only.
     */
    bounded: boolean;
}

/**
 * One page of the rebuild's walk: the stale sources among the page's rows,
 * and the cursor of the next page (null when the walk is over).
 */
export interface RebuildPage {
    ids: string[];
    next: string | null;
}

/**
 * The function's rows as matches. Every row carries the same `bounded`; no
 * row (nothing matched) is never bounded.
 */
export function matchesOf(rows: ReadonlyArray<{ workItemId: string; commentId: string | null; rank: number | string; bounded: boolean | null }>): SearchVectorMatches {
    return {
        matches: rows.map((r) => ({ workItemId: r.workItemId, commentId: r.commentId, rank: Number(r.rank) })),
        bounded: rows.some((r) => r.bounded === true),
    };
}

function rebuildPageOf(rows: ReadonlyArray<{ id: string; stale: boolean }>): RebuildPage {
    return {
        ids: rows.filter((r) => r.stale).map((r) => r.id),
        next: rows.length === REBUILD_PAGE_SIZE ? rows[rows.length - 1]!.id : null,
    };
}

/** The most matched items one read returns (the list filter's bound). */
export const SEARCH_MATCH_CAP = 1000;

/**
 * The most matching vectors a content match ranks (owner decision 250): the
 * function walks the matches newest first (the vector's `updatedAt`, the
 * time its text was last written) and ranks the first this many. Fixed in
 * `search_item_contents`'s body; this constant names it for the docs and
 * the tests.
 */
export const CONTENT_CANDIDATE_BOUND = 2000;

/** One page of sources the rebuild reads. */
export const REBUILD_PAGE_SIZE = 500;

/** The most sources one bulk seed statement writes (`insertBulkForSeed`). */
export const SEED_BULK_MAX = 10_000;

export class SearchVectorRepository {
    /**
     * Write (or replace) one source's vector from its plaintext, in the
     * caller's transaction; an empty text (after `searchableText`) removes it.
     */
    static async replaceForSource(
        db: PrismaTx,
        ctx: RequestContext,
        source: SearchVectorSource,
        plaintext: string | null | undefined,
        opts: { keepTime?: boolean } = {},
    ): Promise<void> {
        if (isAttachmentName(source)) {
            const name = fileNameSearchText(plaintext);
            if ((source.workItemId === null) === (source.pageId === null)) throw new Error('an attachment name is an item\'s or a page\'s');
            if (!name) {
                await SearchVectorRepository.removeForSource(db, ctx, source);
                return;
            }
            const time = opts.keepTime ? Prisma.sql`"AttachmentSearchVector"."updatedAt"` : Prisma.sql`EXCLUDED."updatedAt"`;
            await db.$executeRaw(Prisma.sql`
                INSERT INTO "AttachmentSearchVector" ("id", "tenantId", "attachmentId", "workItemId", "commentId", "pageId", "lexemes", "configName", "revision", "updatedAt")
                VALUES (${randomUUID()}, ${ctx.tenantId}, ${source.attachmentId}, ${source.workItemId}, ${source.commentId}, ${source.pageId},
                        to_tsvector('islestone_bg_en', ${name}), 'islestone_bg_en', ${SEARCH_VECTOR_REVISION}, now())
                ON CONFLICT ("attachmentId")
                DO UPDATE SET "lexemes" = EXCLUDED."lexemes", "configName" = EXCLUDED."configName",
                              "revision" = EXCLUDED."revision", "updatedAt" = ${time}`);
            return;
        }
        const text = searchableText(plaintext);
        if (!text) {
            await SearchVectorRepository.removeForSource(db, ctx, source);
            return;
        }
        const id = randomUUID();
        // The row's `updatedAt` is when its source's text was last written:
        // the content match walks it newest first (decision 250). The rebuild
        // re-vectorises text nobody changed, so it keeps an existing row's.
        const time = opts.keepTime ? Prisma.sql`"SearchVector"."updatedAt"` : Prisma.sql`EXCLUDED."updatedAt"`;
        if (source.commentId === null) {
            await db.$executeRaw(Prisma.sql`
                INSERT INTO "SearchVector" ("id", "tenantId", "workItemId", "commentId", "lexemes", "configName", "revision", "updatedAt")
                VALUES (${id}, ${ctx.tenantId}, ${source.workItemId}, NULL,
                        to_tsvector('islestone_bg_en', ${text}), 'islestone_bg_en', ${SEARCH_VECTOR_REVISION}, now())
                ON CONFLICT ("tenantId", "workItemId") WHERE "commentId" IS NULL
                DO UPDATE SET "lexemes" = EXCLUDED."lexemes", "configName" = EXCLUDED."configName",
                              "revision" = EXCLUDED."revision", "updatedAt" = ${time}`);
            return;
        }
        await db.$executeRaw(Prisma.sql`
            INSERT INTO "SearchVector" ("id", "tenantId", "workItemId", "commentId", "lexemes", "configName", "revision", "updatedAt")
            VALUES (${id}, ${ctx.tenantId}, ${source.workItemId}, ${source.commentId},
                    to_tsvector('islestone_bg_en', ${text}), 'islestone_bg_en', ${SEARCH_VECTOR_REVISION}, now())
            ON CONFLICT ("tenantId", "commentId") WHERE "commentId" IS NOT NULL
            DO UPDATE SET "lexemes" = EXCLUDED."lexemes", "configName" = EXCLUDED."configName",
                          "revision" = EXCLUDED."revision", "updatedAt" = ${time}`);
    }

    /**
     * The scale seeder's bulk path (Hardening H2a, owner decision 171;
     * docs/performance.md): the vectors of many NEW sources in one statement,
     * each computed by PostgreSQL from its plaintext through the same
     * `searchableText` and the same configuration as `replaceForSource`, so a
     * seeded vector equals the one the seam would have written. Inserts only,
     * at most {@link SEED_BULK_MAX} sources; an empty text writes nothing. Its
     * one caller is `scripts/seed-scale/` (`tests/guards/search-vector-write-seam.test.ts`
     * pins it): the application writes a vector through `replaceForSource`,
     * in the transaction that writes the text. Returns the rows written.
     */
    static async insertBulkForSeed(
        db: PrismaTx,
        ctx: RequestContext,
        sources: ReadonlyArray<SearchVectorTextSource & { plaintext: string | null }>,
    ): Promise<number> {
        if (sources.length > SEED_BULK_MAX) throw new Error(`insertBulkForSeed takes at most ${SEED_BULK_MAX} sources`);
        const ids: string[] = [];
        const items: string[] = [];
        const comments: Array<string | null> = [];
        const texts: string[] = [];
        for (const s of sources) {
            const text = searchableText(s.plaintext);
            if (!text) continue;
            ids.push(randomUUID());
            items.push(s.workItemId);
            comments.push(s.commentId);
            texts.push(text);
        }
        if (ids.length === 0) return 0;
        return db.$executeRaw(Prisma.sql`
            INSERT INTO "SearchVector" ("id", "tenantId", "workItemId", "commentId", "lexemes", "configName", "revision", "updatedAt")
            SELECT t."id", ${ctx.tenantId}, t."workItemId", t."commentId",
                   to_tsvector('islestone_bg_en', t."text"), 'islestone_bg_en', ${SEARCH_VECTOR_REVISION}, now()
              FROM unnest(${ids}::text[], ${items}::text[], ${comments}::text[], ${texts}::text[]) AS t("id", "workItemId", "commentId", "text")`);
    }

    /**
     * The scale seed's bulk path for attachment names (4.4b; H2a): as
     * {@link insertBulkForSeed}, through `fileNameSearchText` and the same
     * configuration; inserts only. Its one caller is `scripts/seed-scale/`.
     */
    static async insertAttachmentNamesBulkForSeed(
        db: PrismaTx,
        ctx: Pick<RequestContext, 'tenantId'>,
        sources: ReadonlyArray<Omit<AttachmentNameSource, 'kind'> & { plaintext: string }>,
    ): Promise<number> {
        if (sources.length > SEED_BULK_MAX) throw new Error(`insertAttachmentNamesBulkForSeed takes at most ${SEED_BULK_MAX} sources`);
        const ids: string[] = [];
        const attachments: string[] = [];
        const items: Array<string | null> = [];
        const pages: Array<string | null> = [];
        const comments: Array<string | null> = [];
        const texts: string[] = [];
        for (const s of sources) {
            const text = fileNameSearchText(s.plaintext);
            if (!text) continue;
            ids.push(randomUUID());
            attachments.push(s.attachmentId);
            items.push(s.workItemId);
            pages.push(s.pageId);
            comments.push(s.commentId);
            texts.push(text);
        }
        if (ids.length === 0) return 0;
        return db.$executeRaw(Prisma.sql`
            INSERT INTO "AttachmentSearchVector" ("id", "tenantId", "attachmentId", "workItemId", "commentId", "pageId", "lexemes", "configName", "revision", "updatedAt")
            SELECT t."id", ${ctx.tenantId}, t."attachmentId", t."workItemId", t."commentId", t."pageId",
                   to_tsvector('islestone_bg_en', t."text"), 'islestone_bg_en', ${SEARCH_VECTOR_REVISION}, now()
              FROM unnest(${ids}::text[], ${attachments}::text[], ${items}::text[], ${comments}::text[], ${pages}::text[], ${texts}::text[])
                   AS t("id", "attachmentId", "workItemId", "commentId", "pageId", "text")`);
    }

    /** Remove one source's vector (a cleared description, a deleted comment, a removed attachment). */
    static async removeForSource(db: PrismaTx, ctx: RequestContext, source: SearchVectorSource): Promise<void> {
        if (isAttachmentName(source)) {
            await db.$executeRaw(Prisma.sql`
                DELETE FROM "AttachmentSearchVector"
                 WHERE "tenantId" = ${ctx.tenantId} AND "attachmentId" = ${source.attachmentId}`);
            return;
        }
        await db.$executeRaw(Prisma.sql`
            DELETE FROM "SearchVector"
             WHERE "tenantId" = ${ctx.tenantId}
               AND "workItemId" = ${source.workItemId}
               AND "commentId" ${source.commentId === null ? Prisma.sql`IS NULL` : Prisma.sql`= ${source.commentId}`}`);
    }

    /**
     * The live, visible items whose description or a live comment matches the
     * query (`websearch_to_tsquery`: words, "phrases", `or`, `-word`), best
     * first, each once with its best source; at most `cap` (at most
     * {@link SEARCH_MATCH_CAP}, which the function also caps). Only the
     * {@link CONTENT_CANDIDATE_BOUND} most recently written matching vectors
     * are ranked (decision 250); `bounded` says when there were more. The
     * workspace is the transaction's `app.tenant_id`, read by the function;
     * `ctx` names nothing to it.
     */
    static async matchItems(db: PrismaTx, _ctx: RequestContext, v: ProjectVisibility, query: string, cap: number): Promise<SearchVectorMatches> {
        const limit = Math.min(Math.max(1, Math.floor(cap)), SEARCH_MATCH_CAP);
        const rows = await db.$queryRaw<Array<{ workItemId: string; commentId: string | null; rank: number; bounded: boolean }>>(Prisma.sql`
            SELECT m."workItemId", m."commentId", m."rank", m."bounded"
              FROM search_item_contents(${query}::text, ${projectVisibilityArgs(v)}, ${limit}::integer) m`);
        return matchesOf(rows);
    }

    /**
     * Items found through a listed attachment's name, or the name of an
     * attachment on one of their comments (4.4b, decision 452), through the
     * SECURITY DEFINER `search_attachment_names`: the attachment live and
     * listed, the item and the comment live, the project live, unarchived and
     * visible, decision 250's bound; each item once, with its best attachment.
     * Ids and ranks only; the rows shown are read by id under row-level
     * security.
     */
    static async matchAttachmentNames(db: PrismaTx, _ctx: RequestContext, v: ProjectVisibility, query: string, cap: number): Promise<AttachmentNameMatches> {
        const limit = Math.min(Math.max(1, Math.floor(cap)), SEARCH_MATCH_CAP);
        const rows = await db.$queryRaw<Array<{ attachmentId: string; workItemId: string; commentId: string | null; rank: number; bounded: boolean }>>(Prisma.sql`
            SELECT m."attachmentId", m."workItemId", m."commentId", m."rank", m."bounded"
              FROM search_attachment_names(${query}::text, ${projectVisibilityArgs(v)}, ${limit}::integer) m`);
        return {
            matches: rows.map((r) => ({ attachmentId: r.attachmentId, workItemId: r.workItemId, commentId: r.commentId, rank: Number(r.rank) })),
            bounded: rows.some((r) => r.bounded === true),
        };
    }

    /**
     * Pages found through a listed attachment's name, or the name of an
     * attachment on one of their comments (4.4c), through the SECURITY DEFINER
     * `search_page_attachment_names`: the attachment live and listed, the page
     * and the comment live, the page's tree the workspace's or a live,
     * unarchived, visible project's, decision 250's bound; each page once,
     * with its best attachment. Ids and ranks only.
     */
    static async matchPageAttachmentNames(db: PrismaTx, _ctx: RequestContext, v: ProjectVisibility, query: string, cap: number): Promise<PageAttachmentNameMatches> {
        const limit = Math.min(Math.max(1, Math.floor(cap)), SEARCH_MATCH_CAP);
        const rows = await db.$queryRaw<Array<{ attachmentId: string; pageId: string; commentId: string | null; rank: number; bounded: boolean }>>(Prisma.sql`
            SELECT m."attachmentId", m."pageId", m."commentId", m."rank", m."bounded"
              FROM search_page_attachment_names(${query}::text, ${projectVisibilityArgs(v)}, ${limit}::integer) m`);
        return {
            matches: rows.map((r) => ({ attachmentId: r.attachmentId, pageId: r.pageId, commentId: r.commentId, rank: Number(r.rank) })),
            bounded: rows.some((r) => r.bounded === true),
        };
    }

    // ── The rebuild (search-index-rebuild) ──────────────────────────────

    /**
     * One page of the rebuild's walk over listed attachments of items, pages
     * (4.4c) and their comments (4.4b, issue #79's rule): the next {@link REBUILD_PAGE_SIZE}
     * live attachments after `afterId` in id order, and of those the ones
     * whose name vector is missing, older than the current revision or built
     * with another configuration (all of them when `force`). Whatever the state
     * of their parents: a restore needs no rebuild. Intake attachments and
     * embedded images are outside it, as they are outside the index.
     */
    static async staleAttachmentPage(db: PrismaTx, ctx: RequestContext, afterId: string | null, opts: { force: boolean }): Promise<RebuildPage> {
        const after = afterId === null ? Prisma.empty : Prisma.sql`AND a."id" > ${afterId}`;
        const rows = await db.$queryRaw<Array<{ id: string; stale: boolean }>>(Prisma.sql`
            SELECT page."id",
                   (${opts.force} OR s."revision" IS NULL OR s."revision" < ${SEARCH_VECTOR_REVISION} OR s."configName" <> 'islestone_bg_en') AS "stale"
              FROM (
                SELECT a."id"
                  FROM "Attachment" a
                 WHERE a."tenantId" = ${ctx.tenantId}
                   AND a."deletedAt" IS NULL
                   AND a."placement" = 'LISTED'
                   AND (a."workItemId" IS NOT NULL OR a."pageId" IS NOT NULL)
                   ${after}
                 ORDER BY a."id" ASC
                 LIMIT ${REBUILD_PAGE_SIZE}
              ) page
              LEFT JOIN LATERAL (
                SELECT v."revision", v."configName"
                  FROM "AttachmentSearchVector" v
                 WHERE v."tenantId" = ${ctx.tenantId}
                   AND v."attachmentId" = page."id"
              ) s ON true
             ORDER BY page."id" ASC`);
        return rebuildPageOf(rows);
    }

    /** The decrypted names of one rebuild page of attachments, with their parents. At most one page. */
    static async attachmentNameTexts(
        db: PrismaTx,
        ctx: RequestContext,
        ids: readonly string[],
    ): Promise<Array<{ id: string; workItemId: string | null; pageId: string | null; commentId: string | null; fileName: string }>> {
        if (ids.length === 0) return [];
        const rows = await db.attachment.findMany({
            where: { tenantId: ctx.tenantId, id: { in: [...ids] }, deletedAt: null, placement: 'LISTED', OR: [{ workItemId: { not: null } }, { pageId: { not: null } }] },
            take: REBUILD_PAGE_SIZE,
            select: { id: true, workItemId: true, pageId: true, commentId: true, storedFile: { select: { fileName: true } } },
        });
        return rows.flatMap((r) =>
            (r.workItemId === null) === (r.pageId === null) ? [] : [{ id: r.id, workItemId: r.workItemId, pageId: r.pageId, commentId: r.commentId, fileName: r.storedFile.fileName }],
        );
    }

    /**
     * One page of the rebuild's walk over work items with a description (issue
     * #79): the next {@link REBUILD_PAGE_SIZE} of them after `afterId` in id
     * order, and of those the ones whose description vector is missing, older
     * than the current revision or built with another configuration (all of
     * them when `force`). The page reads only its own rows: the items by the
     * `(id, tenantId)` key from the cursor, then each one's vector through
     * `SearchVector_one_per_description`, never the workspace's whole vector
     * table. `next` is the last item the page read (the cursor of the next
     * page), or null when the walk is over. Deleted items are included: a
     * restore needs no rebuild. Ids only; the caller reads the text through
     * the decrypting client.
     */
    static async staleDescriptionPage(db: PrismaTx, ctx: RequestContext, afterId: string | null, opts: { force: boolean }): Promise<RebuildPage> {
        const after = afterId === null ? Prisma.empty : Prisma.sql`AND w."id" > ${afterId}`;
        const rows = await db.$queryRaw<Array<{ id: string; stale: boolean }>>(Prisma.sql`
            SELECT page."id",
                   (${opts.force} OR s."revision" IS NULL OR s."revision" < ${SEARCH_VECTOR_REVISION} OR s."configName" <> 'islestone_bg_en') AS "stale"
              FROM (
                SELECT w."id"
                  FROM "WorkItem" w
                 WHERE w."tenantId" = ${ctx.tenantId}
                   AND w."description" IS NOT NULL
                   ${after}
                 ORDER BY w."id" ASC
                 LIMIT ${REBUILD_PAGE_SIZE}
              ) page
              LEFT JOIN LATERAL (
                SELECT v."revision", v."configName"
                  FROM "SearchVector" v
                 WHERE v."tenantId" = ${ctx.tenantId}
                   AND v."workItemId" = page."id"
                   AND v."commentId" IS NULL
              ) s ON true
             ORDER BY page."id" ASC`);
        return rebuildPageOf(rows);
    }

    /** As {@link staleDescriptionPage}, for live comments (`SearchVector_one_per_comment`). */
    static async staleCommentPage(db: PrismaTx, ctx: RequestContext, afterId: string | null, opts: { force: boolean }): Promise<RebuildPage> {
        const after = afterId === null ? Prisma.empty : Prisma.sql`AND c."id" > ${afterId}`;
        const rows = await db.$queryRaw<Array<{ id: string; stale: boolean }>>(Prisma.sql`
            SELECT page."id",
                   (${opts.force} OR s."revision" IS NULL OR s."revision" < ${SEARCH_VECTOR_REVISION} OR s."configName" <> 'islestone_bg_en') AS "stale"
              FROM (
                SELECT c."id"
                  FROM "Comment" c
                 WHERE c."tenantId" = ${ctx.tenantId}
                   AND c."deletedAt" IS NULL
                   AND c."workItemId" IS NOT NULL
                   ${after}
                 ORDER BY c."id" ASC
                 LIMIT ${REBUILD_PAGE_SIZE}
              ) page
              LEFT JOIN LATERAL (
                SELECT v."revision", v."configName"
                  FROM "SearchVector" v
                 WHERE v."tenantId" = ${ctx.tenantId}
                   AND v."commentId" = page."id"
              ) s ON true
             ORDER BY page."id" ASC`);
        return rebuildPageOf(rows);
    }

    /**
     * The decrypted descriptions of one rebuild page, by id. Deleted items
     * are read too, BY DESIGN (a restore needs no rebuild); this read feeds
     * only `replaceForSource`, never a person. At most one page.
     */
    static async descriptionTexts(db: PrismaTx, ctx: RequestContext, ids: readonly string[]): Promise<Map<string, string | null>> {
        if (ids.length === 0) return new Map();
        const rows = await db.workItem.findMany({
            where: { tenantId: ctx.tenantId, id: { in: [...ids] } },
            take: REBUILD_PAGE_SIZE,
            select: { id: true, description: true },
        });
        return new Map(rows.map((r) => [r.id, r.description] as const));
    }

    /** The decrypted bodies of one rebuild page of live comments, by id. */
    static async commentTexts(db: PrismaTx, ctx: RequestContext, ids: readonly string[]): Promise<Array<{ id: string; workItemId: string; body: string }>> {
        if (ids.length === 0) return [];
        // Item comments only: a page comment (4.1d) has no item, and its
        // words are searched from 4.1f through a page's own vectors.
        const rows = await db.comment.findMany({
            where: { tenantId: ctx.tenantId, id: { in: [...ids] }, deletedAt: null, workItemId: { not: null } },
            take: REBUILD_PAGE_SIZE,
            select: { id: true, workItemId: true, body: true },
        });
        return rows.flatMap((r) => (r.workItemId === null ? [] : [{ id: r.id, workItemId: r.workItemId, body: r.body }]));
    }

    /**
     * Rows a source no longer has a reason to keep: a deleted comment's vector
     * (a soft delete before 2.7f, or one that raced the delete). Removed by the
     * rebuild so a search never reads them, even past the join's filter.
     */
    static async removeDeletedCommentRows(db: PrismaTx, ctx: RequestContext): Promise<number> {
        return db.$executeRaw(Prisma.sql`
            DELETE FROM "SearchVector" s
             USING "Comment" c
             WHERE s."tenantId" = ${ctx.tenantId}
               AND c."tenantId" = s."tenantId"
               AND c."id" = s."commentId"
               AND c."deletedAt" IS NOT NULL`);
    }
}
