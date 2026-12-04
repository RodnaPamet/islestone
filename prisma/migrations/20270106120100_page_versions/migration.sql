-- Sub-phase 4.1e: page versions (docs/porting/maps/4.1.md, "Versions
-- (decisions 348 to 350; 4.1e)"; ADR 0015 §4; ADR 0006 "Page version"; owner
-- decisions 348 to 350).
--
--   1. `PageVersion`: the page's content JSON at one moment (decision 348),
--      encrypted through the manifest, numbered from 1 per page, made by the
--      collaboration server's store path only (automatically, saved, before a
--      restore; decision 349). A tenant table with its grants and the
--      canonical RLS.
--   2. The CHECKs: a positive number and revision; a name only on a saved
--      version, 1..120 characters; a person on every version but an
--      automatic one.
--   3. Write-once (`page_version_write_once`): an UPDATE is refused unless it
--      is the key rotations' re-wrap of `contentJson` (one ciphertext for
--      another, every other column unchanged); a DELETE is refused unless the
--      version is AUTOMATIC (the compaction job thins those, decision 349) or
--      the delete is a cascade (the page's purge, the workspace's delete:
--      `pg_trigger_depth() > 1`). Saved and before-restore versions are kept
--      for the page's life.
--   4. `PageContent.editingSince` and `contributorIds`: the store path's
--      bookkeeping for automatic versions (when the editing session began,
--      and who edited since the last version).
--
-- The previous image keeps working: it never reads the new table or columns,
-- and its store path writes `PageContent` without them (their defaults hold).

-- ─── 1) Prisma's DDL ─────────────────────────────────────────────

ALTER TABLE "PageContent" ADD COLUMN     "contributorIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "editingSince" TIMESTAMP(3);

CREATE TABLE "PageVersion" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "origin" "PageVersionOrigin" NOT NULL,
    "name" TEXT,
    "contentJson" TEXT NOT NULL,
    "schemaRevision" INTEGER NOT NULL,
    "createdByUserId" TEXT,
    "contributorIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PageVersion_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PageVersion_tenantId_origin_createdAt_idx" ON "PageVersion"("tenantId", "origin", "createdAt");

CREATE UNIQUE INDEX "PageVersion_tenantId_pageId_number_key" ON "PageVersion"("tenantId", "pageId", "number");

ALTER TABLE "PageVersion" ADD CONSTRAINT "PageVersion_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A purged page takes its versions (decision 344).
ALTER TABLE "PageVersion" ADD CONSTRAINT "PageVersion_pageId_tenantId_fkey" FOREIGN KEY ("pageId", "tenantId") REFERENCES "Page"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── 2) CHECKs ────────────────────────────────────────────────────

ALTER TABLE "PageVersion" ADD CONSTRAINT "PageVersion_number_positive"
    CHECK ("number" >= 1 AND "schemaRevision" >= 1);

-- A name belongs to a saved version alone, and is 1..120 characters.
ALTER TABLE "PageVersion" ADD CONSTRAINT "PageVersion_name"
    CHECK ("name" IS NULL OR ("origin" = 'SAVED' AND char_length("name") BETWEEN 1 AND 120));

-- A saved or before-restore version names the person who made it; an automatic one nobody.
ALTER TABLE "PageVersion" ADD CONSTRAINT "PageVersion_creator"
    CHECK (("origin" = 'AUTOMATIC') = ("createdByUserId" IS NULL));

-- ─── 3) Write-once ────────────────────────────────────────────────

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

    -- The key rotations' re-wrap: one ciphertext of the content for another,
    -- every other column unchanged.
    IF NEW."contentJson" IS DISTINCT FROM OLD."contentJson"
       AND OLD."contentJson" ~ '^v[0-9]+:' AND NEW."contentJson" ~ '^v[0-9]+:'
       AND (NEW."id", NEW."tenantId", NEW."pageId", NEW."number", NEW."origin", NEW."name", NEW."schemaRevision",
            NEW."createdByUserId", NEW."contributorIds", NEW."createdAt")
           IS NOT DISTINCT FROM
           (OLD."id", OLD."tenantId", OLD."pageId", OLD."number", OLD."origin", OLD."name", OLD."schemaRevision",
            OLD."createdByUserId", OLD."contributorIds", OLD."createdAt") THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'A page version is never changed'
        USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER page_version_write_once
    BEFORE UPDATE OR DELETE ON "PageVersion"
    FOR EACH ROW EXECUTE FUNCTION page_version_write_once();

-- ─── Grants and RLS ───────────────────────────────────────────────

-- UPDATE for the key rotations' re-wrap only, DELETE for the compaction only
-- (the trigger refuses everything else).
GRANT SELECT, INSERT, UPDATE, DELETE ON "PageVersion" TO app_user;

ALTER TABLE "PageVersion" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PageVersion" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PageVersion"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "PageVersion"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "PageVersion"
    USING (current_setting('role') != 'app_user');
