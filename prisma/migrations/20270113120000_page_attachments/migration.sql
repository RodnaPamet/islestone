-- Sub-phase 4.4c: files on pages and canvases, "Allow this file" and the
-- re-check (docs/porting/maps/4.4.md, "Attachments on items, comments and
-- pages", "Search over file names", "Rules no decision names (4.4c, as
-- built)"; ADR 0017; ADR 0008 as amended by owner decision 452; owner
-- decisions 462, 519 and 520; docs/files.md, "Pages and canvases (4.4c)").
--
-- Four parts. Each one only adds or admits: the previous image keeps working
-- while this one rolls out.
--
--   1. `search_page_attachment_names`, the page branch of the search over
--      file names: the names of live, listed attachments of pages and of page
--      comments. A function of its own beside `search_attachment_names`, so
--      that one's pinned body does not change and the previous image's calls
--      of it answer what they did.
--   2. `FileUpload_parent_columns` widened for a page comment being written:
--      an upload attached while the comment does not exist yet names the page
--      and no comment; `addPageComment` binds it.
--   3. `stored_file_write_once` admitting the re-check (decision 462): a held
--      file that is not allowed may move to CLEAN, its key from held/ to
--      files/, and a file that could not be checked may become QUARANTINED.
--      Nothing else about a finished check changes.
--   4. The walk's index for a page's vectors.

-- ─── 1) The search function, page branch ─────────────────────────
--
-- `SearchVectorRepository.matchPageAttachmentNames`. Decision 245's pattern
-- with the page tree's visibility (a workspace page, or one of a live,
-- unarchived project in the visibility input), every predicate in its own
-- WHERE (the attachment live and LISTED, the page live, the comment live),
-- ids and ranks only, a hard cap, a fixed search path, EXECUTE for app_user
-- alone. Decision 250's bound, as `search_attachment_names` has it. Each page
-- once, with its best attachment.
CREATE FUNCTION search_page_attachment_names(
    p_query text,
    p_all_projects boolean,
    p_project_ids text[],
    p_limit integer
)
RETURNS TABLE ("attachmentId" text, "pageId" text, "commentId" text, "rank" double precision, "bounded" boolean)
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
        SELECT s."id", s."attachmentId", s."pageId", s."commentId", s."lexemes", s."updatedAt"
          FROM (SELECT s."id", s."tenantId", s."attachmentId", s."pageId", s."commentId", s."lexemes", s."updatedAt"
                  FROM public."AttachmentSearchVector" s
                 WHERE s."tenantId" = v_tenant AND s."configName" = 'islestone_bg_en'
                 ORDER BY s."updatedAt" DESC, s."id" DESC
                 LIMIT 50000) s
          JOIN public."Attachment" a ON a."id" = s."attachmentId" AND a."tenantId" = s."tenantId"
          JOIN public."Page" g ON g."id" = s."pageId" AND g."tenantId" = s."tenantId"
          LEFT JOIN public."Project" p ON p."id" = g."projectId" AND p."tenantId" = g."tenantId"
         WHERE (SELECT z."large" FROM sized z) AND (SELECT z."dense" FROM dense z)
           AND s."lexemes" @@ websearch_to_tsquery('islestone_bg_en', p_query)
           AND a."deletedAt" IS NULL AND a."placement" = 'LISTED'
           AND g."deletedAt" IS NULL
           AND (s."commentId" IS NULL
                OR EXISTS (SELECT 1 FROM public."Comment" c
                            WHERE c."id" = s."commentId" AND c."tenantId" = v_tenant AND c."deletedAt" IS NULL))
           AND (g."projectId" IS NULL OR (p."deletedAt" IS NULL AND p."archivedAt" IS NULL AND (p_all_projects IS TRUE OR g."projectId" = ANY (COALESCE(p_project_ids, '{}'::text[])))))
         ORDER BY s."updatedAt" DESC, s."id" DESC
         LIMIT 2001
    ), matched AS MATERIALIZED (
        -- Every match of a live, listed attachment, on the vector index.
        SELECT s."id", s."attachmentId", s."pageId", s."commentId", s."lexemes", s."updatedAt"
          FROM public."AttachmentSearchVector" s
          JOIN public."Attachment" a ON a."id" = s."attachmentId" AND a."tenantId" = s."tenantId"
         WHERE s."tenantId" = v_tenant AND s."configName" = 'islestone_bg_en'
           AND s."lexemes" @@ websearch_to_tsquery('islestone_bg_en', p_query)
           AND a."deletedAt" IS NULL AND a."placement" = 'LISTED'
    ), live AS MATERIALIZED (
        -- The live pages in a tree the caller reads, index-only.
        SELECT g."id"
          FROM public."Page" g
          LEFT JOIN public."Project" p ON p."id" = g."projectId" AND p."tenantId" = g."tenantId"
         WHERE g."tenantId" = v_tenant
           AND g."deletedAt" IS NULL
           AND (g."projectId" IS NULL OR (p."deletedAt" IS NULL AND p."archivedAt" IS NULL AND (p_all_projects IS TRUE OR g."projectId" = ANY (COALESCE(p_project_ids, '{}'::text[])))))
    ), candidates AS MATERIALIZED (
        SELECT k."id", k."attachmentId", k."pageId", k."commentId", k."lexemes", k."updatedAt"
          FROM recent k
         WHERE (SELECT count(*) FROM recent) > 2000
        UNION ALL
        SELECT k."id", k."attachmentId", k."pageId", k."commentId", k."lexemes", k."updatedAt"
          FROM (
            SELECT s."id", s."attachmentId", s."pageId", s."commentId", s."lexemes", s."updatedAt"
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
    SELECT /* islestone:search-definer */ m."attachmentId", m."pageId", m."commentId", m."rank", m."bounded"
      FROM (
        SELECT DISTINCT ON (r."pageId") r."attachmentId", r."pageId", r."commentId",
               ts_rank(r."lexemes", websearch_to_tsquery('islestone_bg_en', p_query))::double precision AS "rank",
               r."bounded"
          FROM (
            SELECT k."attachmentId", k."pageId", k."commentId", k."lexemes",
                   (count(*) OVER ()) > 2000 AS "bounded",
                   row_number() OVER (ORDER BY k."updatedAt" DESC, k."id" DESC) AS "recency"
              FROM candidates k
          ) r
         WHERE r."recency" <= 2000
         ORDER BY r."pageId", "rank" DESC, (r."commentId" IS NULL) DESC, r."attachmentId" ASC
      ) m
     ORDER BY m."rank" DESC, m."pageId" ASC
     LIMIT LEAST(GREATEST(COALESCE(p_limit, 0), 0), 1000);
END;
$fn$;

ALTER FUNCTION search_page_attachment_names(text, boolean, text[], integer) OWNER TO app_search_definer;
REVOKE ALL ON FUNCTION search_page_attachment_names(text, boolean, text[], integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION search_page_attachment_names(text, boolean, text[], integer) TO app_user;

-- ─── 2) An upload attached while its page comment is written ─────

ALTER TABLE "FileUpload" DROP CONSTRAINT "FileUpload_parent_columns";
ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_parent_columns" CHECK (
    ("parent" = 'WORK_ITEM' AND "workItemId" IS NOT NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL)
    OR ("parent" = 'COMMENT' AND "commentId" IS NOT NULL AND (("workItemId" IS NOT NULL) <> ("pageId" IS NOT NULL)) AND "intakeRequestId" IS NULL)
    OR ("parent" = 'COMMENT' AND "commentId" IS NULL AND (("workItemId" IS NOT NULL) <> ("pageId" IS NOT NULL)) AND "intakeRequestId" IS NULL)
    OR ("parent" = 'PAGE' AND "pageId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "intakeRequestId" IS NULL)
    OR ("parent" = 'INTAKE_REQUEST' AND "intakeRequestId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL)
);

-- A page comment's draft uploads, found by `addPageComment` (the uploader's
-- own, of that page, not yet bound).
CREATE INDEX "FileUpload_page_comment_drafts" ON "FileUpload" ("tenantId", "pageId", "uploadedByUserId")
    WHERE "parent" = 'COMMENT' AND "commentId" IS NULL AND "pageId" IS NOT NULL;

-- ─── 3) The re-check ─────────────────────────────────────────────
--
-- Decision 462: anyone who sees a held file may ask for a re-check. The
-- trigger admitted no change of a finished check; it now admits exactly the
-- two a re-check can find, and only while the file is not allowed:
--   QUARANTINED or UNCHECKED -> CLEAN (the key moves from held/ to files/);
--   UNCHECKED -> QUARANTINED (the key stays under held/).
-- A CLEAN file never changes, and neither does an allowed one.
CREATE OR REPLACE FUNCTION stored_file_write_once()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    v_recheck boolean := OLD."allowedAt" IS NULL AND NEW."allowedAt" IS NULL
        AND ((OLD."check" IN ('QUARANTINED', 'UNCHECKED') AND NEW."check" = 'CLEAN')
             OR (OLD."check" = 'UNCHECKED' AND NEW."check" = 'QUARANTINED'));
BEGIN
    IF NEW."id" IS DISTINCT FROM OLD."id"
        OR NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
        OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
        OR NEW."byteCount" IS DISTINCT FROM OLD."byteCount"
        OR NEW."provider" IS DISTINCT FROM OLD."provider"
        OR NEW."uploadedByUserId" IS DISTINCT FROM OLD."uploadedByUserId" THEN
        RAISE EXCEPTION 'StoredFile: a file''s identity, bytes and provider never change'
            USING ERRCODE = 'check_violation';
    END IF;
    IF (OLD."sha256" IS NOT NULL AND NEW."sha256" IS DISTINCT FROM OLD."sha256")
        OR (OLD."contentType" IS NOT NULL AND NEW."contentType" IS DISTINCT FROM OLD."contentType") THEN
        RAISE EXCEPTION 'StoredFile: the hash and the detected type are written once'
            USING ERRCODE = 'check_violation';
    END IF;
    IF OLD."check" <> 'PENDING' AND NEW."check" IS DISTINCT FROM OLD."check" AND NOT v_recheck THEN
        RAISE EXCEPTION 'StoredFile: a finished check changes only by a re-check of a held file that is not allowed'
            USING ERRCODE = 'check_violation';
    END IF;
    IF OLD."allowedAt" IS NOT NULL AND (
        NEW."allowedAt" IS DISTINCT FROM OLD."allowedAt"
        OR NEW."allowedByUserId" IS DISTINCT FROM OLD."allowedByUserId"
        OR NEW."allowReason" IS NULL
    ) THEN
        RAISE EXCEPTION 'StoredFile: an allowance is never changed or taken back'
            USING ERRCODE = 'check_violation';
    END IF;
    IF OLD."storageKey" IS NOT NULL AND NEW."storageKey" IS DISTINCT FROM OLD."storageKey"
        AND NOT (((OLD."allowedAt" IS NULL AND NEW."allowedAt" IS NOT NULL) OR (v_recheck AND NEW."check" = 'CLEAN'))
                 AND position('/held/' IN OLD."storageKey") > 0
                 AND NEW."storageKey" = replace(OLD."storageKey", '/held/', '/files/')) THEN
        RAISE EXCEPTION 'StoredFile: a key is written once (an allowance or a clean re-check moves held/ to files/)'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

-- ─── 4) A page's name vectors ────────────────────────────────────

CREATE INDEX "AttachmentSearchVector_tenantId_pageId_idx" ON "AttachmentSearchVector"("tenantId", "pageId");
