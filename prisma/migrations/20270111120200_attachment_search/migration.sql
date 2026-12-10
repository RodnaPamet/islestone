-- Sub-phase 4.4b: uploads and attachments on items and comments
-- (docs/porting/maps/4.4.md, "Search over file names", "The upload path";
-- ADR 0017; ADR 0008 as amended by owner decision 452; docs/search.md,
-- "Attachment names (4.4b)").
--
-- Three parts:
--
--   1. `AttachmentSearchVector`: the stemmed words of each LISTED attachment's
--      name on a work item or on a comment of one (decision 452: the name
--      stays encrypted; its stemmed words are plaintext here, in every dump
--      and backup, as decision 124 accepted for descriptions). A sibling of
--      `SearchVector` and `PageSearchVector`, so their pinned functions do not
--      change. Written only through `SearchVectorRepository`'s seam.
--   2. `search_attachment_names`, decision 245's scoped SECURITY DEFINER
--      pattern with decision 250's bound, the item and item-comment branches
--      (4.4c replaces it, in a migration of its own, to add pages).
--   3. `FileUpload_parent_columns` widened for a comment being written: an
--      upload attached while the comment does not exist yet names the item
--      and no comment (`commentId` NULL); `addComment` binds it. An
--      attachment's own CHECK is unchanged: an attachment always names its
--      comment.

-- ─── 1) The vectors ───────────────────────────────────────────────

CREATE TABLE "AttachmentSearchVector" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "attachmentId" TEXT NOT NULL,
    "workItemId" TEXT,
    "commentId" TEXT,
    "pageId" TEXT,
    "lexemes" tsvector NOT NULL,
    "configName" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AttachmentSearchVector_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AttachmentSearchVector_attachmentId_key" ON "AttachmentSearchVector"("attachmentId");

-- The search-index rebuild walks a workspace's attachments in id order (`staleAttachmentPage`).
CREATE INDEX "Attachment_tenantId_id_idx" ON "Attachment"("tenantId", "id");

CREATE INDEX "AttachmentSearchVector_tenantId_workItemId_idx" ON "AttachmentSearchVector"("tenantId", "workItemId");

CREATE INDEX "AttachmentSearchVector_tenantId_revision_idx" ON "AttachmentSearchVector"("tenantId", "revision");

ALTER TABLE "AttachmentSearchVector" ADD CONSTRAINT "AttachmentSearchVector_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AttachmentSearchVector" ADD CONSTRAINT "AttachmentSearchVector_attachmentId_fkey" FOREIGN KEY ("attachmentId") REFERENCES "Attachment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- What Prisma cannot declare: the match index and the walk's index, both
-- tenant-leading and partial on the configuration (every match names it),
-- and the CHECKs. The drift check ignores the partial indexes.
CREATE INDEX "AttachmentSearchVector_search_lexemes" ON "AttachmentSearchVector"
    USING gin ("tenantId", "lexemes")
    WHERE "configName" = 'islestone_bg_en';

CREATE INDEX "AttachmentSearchVector_search_recent" ON "AttachmentSearchVector" ("tenantId", "updatedAt", "id")
    WHERE "configName" = 'islestone_bg_en';

ALTER TABLE "AttachmentSearchVector" ADD CONSTRAINT "AttachmentSearchVector_config_name"
    CHECK ("configName" = 'islestone_bg_en');
ALTER TABLE "AttachmentSearchVector" ADD CONSTRAINT "AttachmentSearchVector_revision_positive"
    CHECK ("revision" >= 1);
-- An item's attachment or an item comment's names its item; a page's (4.4c) its page.
ALTER TABLE "AttachmentSearchVector" ADD CONSTRAINT "AttachmentSearchVector_one_parent"
    CHECK (("workItemId" IS NOT NULL) <> ("pageId" IS NOT NULL));

-- ─── 2) Grants and canonical RLS ──────────────────────────────────

-- UPDATE: a write replaces its row (`INSERT … ON CONFLICT DO UPDATE`).
-- DELETE: a person's removal deletes the attachment's vector.
GRANT SELECT, INSERT, UPDATE, DELETE ON "AttachmentSearchVector" TO app_user;

ALTER TABLE "AttachmentSearchVector" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AttachmentSearchVector" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AttachmentSearchVector"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "AttachmentSearchVector"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "AttachmentSearchVector"
    USING (current_setting('role') != 'app_user');

-- The owner of the search functions reads exactly the columns the match
-- needs: never a file's name, which is ciphertext in "Attachment"'s stored
-- file anyway.
GRANT SELECT ("id", "tenantId", "attachmentId", "workItemId", "commentId", "pageId", "lexemes", "configName", "updatedAt") ON "AttachmentSearchVector" TO app_search_definer;
GRANT SELECT ("id", "tenantId", "placement", "deletedAt") ON "Attachment" TO app_search_definer;

-- ─── 3) The search function ───────────────────────────────────────
--
-- `SearchVectorRepository.matchAttachmentNames`. Decision 245's pattern: the
-- workspace from app.tenant_id and never an argument, every predicate in its
-- own WHERE (the attachment live and LISTED, the item live, the comment live,
-- the project live and unarchived, the caller's visibility), ids and ranks
-- only, a hard cap, a fixed search path, EXECUTE for app_user alone. Decision
-- 250's bound: the newest 2,000 live, visible matching vectors are ranked,
-- read one past the bound, reached by the walk on
-- `AttachmentSearchVector_search_recent` in a workspace of 100,000 vectors or
-- more for a query dense among the newest 2,000, else by every match on
-- `AttachmentSearchVector_search_lexemes`; "bounded" says the bound cut them.
-- Each item once, with its best attachment.
CREATE FUNCTION search_attachment_names(
    p_query text,
    p_all_projects boolean,
    p_project_ids text[],
    p_limit integer
)
RETURNS TABLE ("attachmentId" text, "workItemId" text, "pageId" text, "commentId" text, "rank" double precision, "bounded" boolean)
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
        -- A large workspace: 100,000 name vectors or more.
        SELECT count(*) >= 100000 AS "large"
          FROM (SELECT s."id" FROM public."AttachmentSearchVector" s
                 WHERE s."tenantId" = v_tenant AND s."configName" = 'islestone_bg_en'
                 ORDER BY s."updatedAt" DESC, s."id" DESC
                 LIMIT 100000) z
    ), dense AS MATERIALIZED (
        -- Do the 2,000 newest vectors hold at least 100 matches?
        SELECT count(*) >= 100 AS "dense"
          FROM (SELECT s."lexemes" FROM public."AttachmentSearchVector" s
                 WHERE s."tenantId" = v_tenant AND s."configName" = 'islestone_bg_en'
                 ORDER BY s."updatedAt" DESC, s."id" DESC
                 LIMIT 2000) z
         WHERE z."lexemes" @@ websearch_to_tsquery('islestone_bg_en', p_query)
    ), recent AS MATERIALIZED (
        -- The walk: the matches among the newest 50,000 vectors, newest first, stopping at 2,001.
        SELECT s."id", s."attachmentId", s."workItemId", s."pageId", s."commentId", s."lexemes", s."updatedAt"
          FROM (SELECT s."id", s."tenantId", s."attachmentId", s."workItemId", s."pageId", s."commentId", s."lexemes", s."updatedAt"
                  FROM public."AttachmentSearchVector" s
                 WHERE s."tenantId" = v_tenant AND s."configName" = 'islestone_bg_en'
                 ORDER BY s."updatedAt" DESC, s."id" DESC
                 LIMIT 50000) s
          JOIN public."Attachment" a ON a."id" = s."attachmentId" AND a."tenantId" = s."tenantId"
          JOIN public."WorkItem" w ON w."id" = s."workItemId" AND w."tenantId" = s."tenantId"
          JOIN public."Project" p ON p."id" = w."projectId" AND p."tenantId" = w."tenantId"
         WHERE (SELECT z."large" FROM sized z) AND (SELECT z."dense" FROM dense z)
           AND s."lexemes" @@ websearch_to_tsquery('islestone_bg_en', p_query)
           AND a."deletedAt" IS NULL AND a."placement" = 'LISTED'
           AND w."deletedAt" IS NULL
           AND (s."commentId" IS NULL
                OR EXISTS (SELECT 1 FROM public."Comment" c
                            WHERE c."id" = s."commentId" AND c."tenantId" = v_tenant AND c."deletedAt" IS NULL))
           AND p."deletedAt" IS NULL AND p."archivedAt" IS NULL
           AND (p_all_projects IS TRUE OR w."projectId" = ANY (COALESCE(p_project_ids, '{}'::text[])))
         ORDER BY s."updatedAt" DESC, s."id" DESC
         LIMIT 2001
    ), matched AS MATERIALIZED (
        -- Every match of a live, listed attachment, on the vector index.
        SELECT s."id", s."attachmentId", s."workItemId", s."pageId", s."commentId", s."lexemes", s."updatedAt"
          FROM public."AttachmentSearchVector" s
          JOIN public."Attachment" a ON a."id" = s."attachmentId" AND a."tenantId" = s."tenantId"
         WHERE s."tenantId" = v_tenant AND s."configName" = 'islestone_bg_en'
           AND s."lexemes" @@ websearch_to_tsquery('islestone_bg_en', p_query)
           AND a."deletedAt" IS NULL AND a."placement" = 'LISTED'
    ), live AS MATERIALIZED (
        -- The live, visible items, index-only.
        SELECT w."id"
          FROM public."WorkItem" w
          JOIN public."Project" p ON p."id" = w."projectId" AND p."tenantId" = w."tenantId"
         WHERE w."tenantId" = v_tenant
           AND w."deletedAt" IS NULL
           AND p."deletedAt" IS NULL AND p."archivedAt" IS NULL
           AND (p_all_projects IS TRUE OR w."projectId" = ANY (COALESCE(p_project_ids, '{}'::text[])))
    ), candidates AS MATERIALIZED (
        SELECT k."id", k."attachmentId", k."workItemId", k."pageId", k."commentId", k."lexemes", k."updatedAt"
          FROM recent k
         WHERE (SELECT count(*) FROM recent) > 2000
        UNION ALL
        SELECT k."id", k."attachmentId", k."workItemId", k."pageId", k."commentId", k."lexemes", k."updatedAt"
          FROM (
            SELECT s."id", s."attachmentId", s."workItemId", s."pageId", s."commentId", s."lexemes", s."updatedAt"
              FROM matched s
              JOIN live l ON l."id" = s."workItemId"
             WHERE (s."commentId" IS NULL
                    OR EXISTS (SELECT 1 FROM public."Comment" c
                                WHERE c."id" = s."commentId" AND c."tenantId" = v_tenant AND c."deletedAt" IS NULL))
             ORDER BY s."updatedAt" DESC, s."id" DESC
             LIMIT 2001
          ) k
         WHERE (SELECT count(*) FROM recent) <= 2000
    )
    SELECT /* islestone:search-definer */ m."attachmentId", m."workItemId", m."pageId", m."commentId", m."rank", m."bounded"
      FROM (
        SELECT DISTINCT ON (r."workItemId") r."attachmentId", r."workItemId", r."pageId", r."commentId",
               ts_rank(r."lexemes", websearch_to_tsquery('islestone_bg_en', p_query))::double precision AS "rank",
               r."bounded"
          FROM (
            SELECT k."attachmentId", k."workItemId", k."pageId", k."commentId", k."lexemes",
                   (count(*) OVER ()) > 2000 AS "bounded",
                   row_number() OVER (ORDER BY k."updatedAt" DESC, k."id" DESC) AS "recency"
              FROM candidates k
          ) r
         WHERE r."recency" <= 2000
         ORDER BY r."workItemId", "rank" DESC, (r."commentId" IS NULL) DESC, r."attachmentId" ASC
      ) m
     ORDER BY m."rank" DESC, m."workItemId" ASC
     LIMIT LEAST(GREATEST(COALESCE(p_limit, 0), 0), 1000);
END;
$fn$;

ALTER FUNCTION search_attachment_names(text, boolean, text[], integer) OWNER TO app_search_definer;
REVOKE ALL ON FUNCTION search_attachment_names(text, boolean, text[], integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION search_attachment_names(text, boolean, text[], integer) TO app_user;

-- ─── 4) An upload attached while its comment is written ───────────

ALTER TABLE "FileUpload" DROP CONSTRAINT "FileUpload_parent_columns";
ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_parent_columns" CHECK (
    ("parent" = 'WORK_ITEM' AND "workItemId" IS NOT NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL)
    OR ("parent" = 'COMMENT' AND "commentId" IS NOT NULL AND (("workItemId" IS NOT NULL) <> ("pageId" IS NOT NULL)) AND "intakeRequestId" IS NULL)
    OR ("parent" = 'COMMENT' AND "commentId" IS NULL AND "workItemId" IS NOT NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL)
    OR ("parent" = 'PAGE' AND "pageId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "intakeRequestId" IS NULL)
    OR ("parent" = 'INTAKE_REQUEST' AND "intakeRequestId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL)
);

-- A comment's draft uploads, found by `addComment` (the uploader's own, of
-- that item, not yet bound) and by the expiry.
CREATE INDEX "FileUpload_comment_drafts" ON "FileUpload" ("tenantId", "workItemId", "uploadedByUserId")
    WHERE "parent" = 'COMMENT' AND "commentId" IS NULL;

-- ─── 5) The two file bells are offered in the bell only ───────────

-- FILE_QUARANTINED and FILE_UNCHECKED (their own migrations before this
-- one) are bell only, as `IN_APP_ONLY_TYPES` in
-- `src/lib/notifications/preferences.ts` says.
ALTER TABLE "NotificationPreference" DROP CONSTRAINT "NotificationPreference_in_app_only_types";
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_in_app_only_types"
    CHECK ("type" NOT IN ('CALENDAR_CHANGE_NOT_APPLIED', 'TIME_OFF_CHANGED_BY_OTHER', 'FILE_QUARANTINED', 'FILE_UNCHECKED') OR "emailDelivery" = 'OFF');
