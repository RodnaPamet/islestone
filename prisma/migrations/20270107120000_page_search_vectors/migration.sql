-- Sub-phase 4.1f: search over page bodies and page comments
-- (docs/porting/maps/4.1.md, "Search (decision 347; an ADR 0008
-- amendment)"; ADR 0008, "Pages, and rich-text descriptions and comments";
-- ADR 0015 §3; owner decisions 347 and 396; docs/search.md, "Pages (4.1f)").
--
-- `PageSearchVector.lexemes` is a PLAINTEXT derivative of two encrypted
-- fields (`PageContent.plainText`, a page's body; `Comment.body`, a page
-- comment's plain-text projection): the stemmed words of the text, with
-- positions. Owner decision 347 accepts that these words are readable in the
-- database, its dumps and the off-host backups, as decision 124 accepted for
-- descriptions and comments. A canvas's plain-text projection (its shape
-- texts) is its body (decision 396). Nothing else is indexed.
--
--   1. Prisma's DDL (the table, its FKs, the tenant-leading btree indexes).
--   2. What Prisma cannot declare: one row per source (two partial uniques),
--      the tenant-leading GIN index over the vector and the recency index,
--      each partial on the configuration, the CHECKs, and the narrow live-page
--      index the content match reads.
--   3. Grants and the canonical RLS.
--   4. `search_page_contents`, on decision 245's pattern and bounded as
--      decision 250 bounds `search_item_contents`.
--
-- Rows are written only by `PageSearchVectorRepository`: the collaboration
-- server's store path and the page-comment usecases, in the transaction that
-- writes the text, and the `search-index-rebuild` job. The page, the comment
-- and the workspace cascade, so the page purge, a comment's cascade and a
-- workspace's purge take the vectors with the text.
--
-- Additive: the previous image reads none of it.

-- ─── 1) Prisma's DDL ──────────────────────────────────────────────

-- CreateTable
CREATE TABLE "PageSearchVector" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "commentId" TEXT,
    "lexemes" tsvector NOT NULL,
    "configName" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PageSearchVector_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PageSearchVector_tenantId_pageId_idx" ON "PageSearchVector"("tenantId", "pageId");

-- CreateIndex
CREATE INDEX "PageSearchVector_tenantId_commentId_idx" ON "PageSearchVector"("tenantId", "commentId");

-- CreateIndex
CREATE INDEX "PageSearchVector_tenantId_revision_idx" ON "PageSearchVector"("tenantId", "revision");

-- AddForeignKey
ALTER TABLE "PageSearchVector" ADD CONSTRAINT "PageSearchVector_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PageSearchVector" ADD CONSTRAINT "PageSearchVector_pageId_tenantId_fkey" FOREIGN KEY ("pageId", "tenantId") REFERENCES "Page"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- A comment's vector goes with it (the page purge's cascade); a soft delete
-- removes it in the usecase. A body row (NULL `commentId`) is not checked by
-- this key (MATCH SIMPLE); a comment's row is of a comment on the same page.
ALTER TABLE "PageSearchVector" ADD CONSTRAINT "PageSearchVector_commentId_pageId_tenantId_fkey" FOREIGN KEY ("commentId", "pageId", "tenantId") REFERENCES "Comment"("id", "pageId", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── 2) One row per source; the vector and recency indexes ────────

CREATE UNIQUE INDEX "PageSearchVector_one_per_body"
    ON "PageSearchVector" ("tenantId", "pageId") WHERE "commentId" IS NULL;
CREATE UNIQUE INDEX "PageSearchVector_one_per_comment"
    ON "PageSearchVector" ("tenantId", "commentId") WHERE "commentId" IS NOT NULL;

-- The match: tenant-leading (`btree_gin`) and partial on the configuration,
-- which every match names, as `SearchVector_search_lexemes` is.
CREATE INDEX "PageSearchVector_search_lexemes" ON "PageSearchVector"
    USING gin ("tenantId", "lexemes")
    WHERE "configName" = 'islestone_bg_en';

-- The walk (decision 250's rule): the newest vectors first.
CREATE INDEX "PageSearchVector_search_recent" ON "PageSearchVector" ("tenantId", "updatedAt", "id")
    WHERE "configName" = 'islestone_bg_en';

ALTER TABLE "PageSearchVector" ADD CONSTRAINT "PageSearchVector_config_name"
    CHECK ("configName" = 'islestone_bg_en');
ALTER TABLE "PageSearchVector" ADD CONSTRAINT "PageSearchVector_revision_positive"
    CHECK ("revision" >= 1);

-- The full match's liveness check reads the workspace's live pages
-- index-only (their ids and trees), as `WorkItem_search_live_ids` serves the
-- item function. Prisma cannot declare a partial index; the drift check
-- ignores it.
CREATE INDEX "Page_search_live_ids" ON "Page" ("tenantId", "id") INCLUDE ("projectId") WHERE "deletedAt" IS NULL;

-- The rebuild's two walks (issue #79's rule: a page of the walk reads only its
-- own rows), each a keyset range of its workspace: the stored projections in
-- page id order (PageContent's tenant-leading index gains the page id, in the
-- schema), and the live page comments in id order (partial, so the walk never
-- reads an item's comment or a deleted one; SQL only, the drift check ignores
-- it).
DROP INDEX "PageContent_tenantId_idx";
CREATE INDEX "PageContent_tenantId_pageId_idx" ON "PageContent"("tenantId", "pageId");
CREATE INDEX "Comment_page_search_live_ids" ON "Comment" ("tenantId", "id") WHERE "pageId" IS NOT NULL AND "deletedAt" IS NULL;

-- ─── 3) Grants and canonical RLS ──────────────────────────────────

-- UPDATE: an edit replaces its row (`INSERT … ON CONFLICT DO UPDATE`).
-- DELETE: an emptied body and a deleted comment remove theirs.
GRANT SELECT, INSERT, UPDATE, DELETE ON "PageSearchVector" TO app_user;

ALTER TABLE "PageSearchVector" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PageSearchVector" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PageSearchVector"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "PageSearchVector"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "PageSearchVector"
    USING (current_setting('role') != 'app_user');

-- The owner of the search functions reads exactly the columns the match
-- needs: never a page's content or a comment's text.
GRANT SELECT ("id", "tenantId", "pageId", "commentId", "lexemes", "configName", "updatedAt") ON "PageSearchVector" TO app_search_definer;

-- ─── 4) Page bodies and comments, bounded ─────────────────────────
--
-- `PageSearchVectorRepository.matchPages`. The candidates are the live,
-- readable vectors matching the query, newest first, at most 2,001 (one past
-- the bound, so a cut is a fact the function holds): a page's body or one of
-- its live comments, the page live, in a tree the caller reads (the
-- workspace's, or a live, unarchived project's in the visibility input, as
-- `search_page_titles` reads trees; the caller asks `pages.view` first). The
-- first 2,000 are ranked, each page once with its best source, best first;
-- "bounded" is true on every row when there were more than 2,000. The two
-- ways to the candidates, the gates between them and the two settings are
-- `search_item_contents`'s (decision 250, migration
-- `20261217120000_search_recent_candidates`), over the page's vectors:
--
--   - the walk, in a large workspace (100,000 page vectors or more) for a
--     query matching at least 100 of the 2,000 newest: the newest 50,000
--     walked on `PageSearchVector_search_recent`, stopping at 2,001 matches;
--   - otherwise every match on `PageSearchVector_search_lexemes` and the
--     workspace's live, readable pages index-only (`Page_search_live_ids`),
--     each materialised, and the newest 2,001 live, readable matches kept.
CREATE FUNCTION search_page_contents(
    p_query text,
    p_all_projects boolean,
    p_project_ids text[],
    p_limit integer
)
RETURNS TABLE ("pageId" text, "commentId" text, "rank" double precision, "bounded" boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET plan_cache_mode = force_custom_plan
SET jit = off
AS $fn$
#variable_conflict use_column
DECLARE
    v_tenant text := NULLIF(current_setting('app.tenant_id', true), '');
BEGIN
    IF v_tenant IS NULL THEN
        RETURN;
    END IF;
    RETURN QUERY
    WITH sized AS MATERIALIZED (
        -- A large workspace: 100,000 page vectors or more (the walk's index,
        -- index-only, at most 100,000 entries read).
        SELECT count(*) >= 100000 AS "large"
          FROM (SELECT s."id" FROM public."PageSearchVector" s
                 WHERE s."tenantId" = v_tenant AND s."configName" = 'islestone_bg_en'
                 ORDER BY s."updatedAt" DESC, s."id" DESC
                 LIMIT 100000) z
    ), dense AS MATERIALIZED (
        -- Do the workspace's 2,000 most recently written page vectors hold
        -- at least 100 matches (5 %)?
        SELECT count(*) >= 100 AS "dense"
          FROM (SELECT s."lexemes" FROM public."PageSearchVector" s
                 WHERE s."tenantId" = v_tenant AND s."configName" = 'islestone_bg_en'
                 ORDER BY s."updatedAt" DESC, s."id" DESC
                 LIMIT 2000) z
         WHERE z."lexemes" @@ websearch_to_tsquery('islestone_bg_en', p_query)
    ), recent AS MATERIALIZED (
        -- The walk: the matches among the workspace's 50,000 most recently
        -- written page vectors, newest first, stopping at 2,001; only in a
        -- large workspace and for a query dense among the newest vectors.
        SELECT s."id", s."pageId", s."commentId", s."lexemes", s."updatedAt"
          FROM (SELECT s."id", s."tenantId", s."pageId", s."commentId", s."lexemes", s."updatedAt"
                  FROM public."PageSearchVector" s
                 WHERE s."tenantId" = v_tenant AND s."configName" = 'islestone_bg_en'
                 ORDER BY s."updatedAt" DESC, s."id" DESC
                 LIMIT 50000) s
          JOIN public."Page" g ON g."id" = s."pageId" AND g."tenantId" = s."tenantId"
          LEFT JOIN public."Project" p ON p."id" = g."projectId" AND p."tenantId" = g."tenantId"
         WHERE (SELECT z."large" FROM sized z) AND (SELECT z."dense" FROM dense z)
           AND s."lexemes" @@ websearch_to_tsquery('islestone_bg_en', p_query)
           AND g."deletedAt" IS NULL
           AND (s."commentId" IS NULL
                OR EXISTS (SELECT 1 FROM public."Comment" c
                            WHERE c."id" = s."commentId" AND c."tenantId" = v_tenant AND c."deletedAt" IS NULL))
           AND (g."projectId" IS NULL OR (p."deletedAt" IS NULL AND p."archivedAt" IS NULL AND (p_all_projects IS TRUE OR g."projectId" = ANY (COALESCE(p_project_ids, '{}'::text[])))))
         ORDER BY s."updatedAt" DESC, s."id" DESC
         LIMIT 2001
    ), matched AS MATERIALIZED (
        -- Every match, on the vector index; read only when the walk did not
        -- reach the bound. Materialised, so no join is planned around it.
        SELECT s."id", s."pageId", s."commentId", s."lexemes", s."updatedAt"
          FROM public."PageSearchVector" s
         WHERE s."tenantId" = v_tenant AND s."configName" = 'islestone_bg_en'
           AND s."lexemes" @@ websearch_to_tsquery('islestone_bg_en', p_query)
    ), live AS MATERIALIZED (
        -- The live pages in a tree the caller reads, index-only
        -- (`Page_search_live_ids`), hashed once against the matches.
        SELECT g."id"
          FROM public."Page" g
          LEFT JOIN public."Project" p ON p."id" = g."projectId" AND p."tenantId" = g."tenantId"
         WHERE g."tenantId" = v_tenant
           AND g."deletedAt" IS NULL
           AND (g."projectId" IS NULL OR (p."deletedAt" IS NULL AND p."archivedAt" IS NULL AND (p_all_projects IS TRUE OR g."projectId" = ANY (COALESCE(p_project_ids, '{}'::text[])))))
    ), candidates AS MATERIALIZED (
        -- The walk's matches when they reach the bound; otherwise the newest
        -- live, readable matches of every match, one past the bound.
        SELECT k."id", k."pageId", k."commentId", k."lexemes", k."updatedAt"
          FROM recent k
         WHERE (SELECT count(*) FROM recent) > 2000
        UNION ALL
        SELECT k."id", k."pageId", k."commentId", k."lexemes", k."updatedAt"
          FROM (
            SELECT s."id", s."pageId", s."commentId", s."lexemes", s."updatedAt"
              FROM matched s
              JOIN live l ON l."id" = s."pageId"
             WHERE (s."commentId" IS NULL
                    OR EXISTS (SELECT 1 FROM public."Comment" c
                                WHERE c."id" = s."commentId" AND c."tenantId" = v_tenant AND c."deletedAt" IS NULL))
             ORDER BY s."updatedAt" DESC, s."id" DESC
             LIMIT 2001
          ) k
         WHERE (SELECT count(*) FROM recent) <= 2000
    )
    SELECT /* islestone:search-definer */ m."pageId", m."commentId", m."rank", m."bounded"
      FROM (
        SELECT DISTINCT ON (r."pageId") r."pageId", r."commentId",
               ts_rank(r."lexemes", websearch_to_tsquery('islestone_bg_en', p_query))::double precision AS "rank",
               r."bounded"
          FROM (
            SELECT k."pageId", k."commentId", k."lexemes",
                   (count(*) OVER ()) > 2000 AS "bounded",
                   row_number() OVER (ORDER BY k."updatedAt" DESC, k."id" DESC) AS "recency"
              FROM candidates k
          ) r
         WHERE r."recency" <= 2000
         ORDER BY r."pageId", "rank" DESC, (r."commentId" IS NULL) DESC, r."commentId" ASC
      ) m
     ORDER BY m."rank" DESC, m."pageId" ASC
     LIMIT LEAST(GREATEST(COALESCE(p_limit, 0), 0), 1000);
END;
$fn$;

ALTER FUNCTION search_page_contents(text, boolean, text[], integer) OWNER TO app_search_definer;
REVOKE ALL ON FUNCTION search_page_contents(text, boolean, text[], integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION search_page_contents(text, boolean, text[], integer) TO app_user;
