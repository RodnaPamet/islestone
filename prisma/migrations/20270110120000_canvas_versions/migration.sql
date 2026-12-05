-- Sub-phase 4.2d: canvas versions keep the canvas's Yjs state (decision 395).
--
--   1. `PageVersion.state`: the canvas's Yjs document at that moment, base64,
--      ENCRYPTED (manifest), beside `contentJson`, which holds the canvas's
--      validated projection (its records, sorted). NULL on a text page's
--      versions, which keep only their projection (4.1e).
--   2. Write-once (`page_version_write_once`, replaced): the key rotations
--      re-wrap one encrypted column at a time, so an UPDATE passes when it
--      replaces one ciphertext of `contentJson` or of `state` for another,
--      and every other column, the other encrypted one included, is
--      unchanged. The DELETE rule is unchanged.
--
-- The previous image keeps working: it never reads the new column, and its
-- store path writes no canvas version (its canvas branch makes none).

-- ─── 1) Prisma's DDL ─────────────────────────────────────────────

ALTER TABLE "PageVersion" ADD COLUMN     "state" TEXT;

-- ─── 2) Write-once ────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION page_version_write_once() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        -- A cascade (the page's purge, the workspace's delete) passes.
        IF pg_trigger_depth() > 1 THEN
            RETURN OLD;
        END IF;
        -- The compaction thins automatic versions; saved and before-restore ones stay.
        IF OLD."origin" = 'AUTOMATIC' THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION 'A saved or before-restore page version is kept for the page''s life'
            USING ERRCODE = 'check_violation';
    END IF;

    -- The key rotations' re-wrap of the content: one ciphertext for another,
    -- every other column unchanged.
    IF NEW."contentJson" IS DISTINCT FROM OLD."contentJson"
       AND OLD."contentJson" ~ '^v[0-9]+:' AND NEW."contentJson" ~ '^v[0-9]+:'
       AND (NEW."id", NEW."tenantId", NEW."pageId", NEW."number", NEW."origin", NEW."name", NEW."schemaRevision",
            NEW."createdByUserId", NEW."contributorIds", NEW."createdAt", NEW."state")
           IS NOT DISTINCT FROM
           (OLD."id", OLD."tenantId", OLD."pageId", OLD."number", OLD."origin", OLD."name", OLD."schemaRevision",
            OLD."createdByUserId", OLD."contributorIds", OLD."createdAt", OLD."state") THEN
        RETURN NEW;
    END IF;
    -- The same re-wrap of a canvas version's state.
    IF NEW."state" IS DISTINCT FROM OLD."state"
       AND OLD."state" ~ '^v[0-9]+:' AND NEW."state" ~ '^v[0-9]+:'
       AND (NEW."id", NEW."tenantId", NEW."pageId", NEW."number", NEW."origin", NEW."name", NEW."schemaRevision",
            NEW."createdByUserId", NEW."contributorIds", NEW."createdAt", NEW."contentJson")
           IS NOT DISTINCT FROM
           (OLD."id", OLD."tenantId", OLD."pageId", OLD."number", OLD."origin", OLD."name", OLD."schemaRevision",
            OLD."createdByUserId", OLD."contributorIds", OLD."createdAt", OLD."contentJson") THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'A page version is never changed'
        USING ERRCODE = 'check_violation';
END;
$$;
