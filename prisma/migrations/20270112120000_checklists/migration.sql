-- Sub-phase 4.5a: checklists and their versions (docs/porting/maps/4.5.md,
-- "The model (4.5a, 4.5b)"; owner decisions 466 to 468; ADR 0018).
--
--   1. `Checklist` (the workspace's, `projectId` NULL, or one project's) and
--      its three version tables: `ChecklistVersion`, `ChecklistSection`,
--      `ChecklistCheck`. A save writes a whole new version.
--   2. What Prisma cannot declare: one name per scope (two partial uniques,
--      archived checklists included), the lengths, the limits (at most 30
--      sections and 300 checks a version, by the positions' ranges and their
--      uniques), the hashes' shape and the pairings.
--   3. `checklist_version_frozen`: no version row is ever changed (decision
--      468). Every UPDATE is refused but the key rotations' re-wrap of the
--      one encrypted column (`ChecklistVersion.description`,
--      `ChecklistCheck.guidance`), every other column unchanged; a DELETE
--      passes only inside a cascade (the project's purge, the workspace's
--      delete).
--   4. `checklist_version_not_empty`: a deferred constraint trigger. Zero is
--      never complete: when the transaction that wrote a version commits,
--      the version holds at least one check and each of its sections does.
--   5. Grants and the canonical RLS. `app_user` holds no DELETE on any of the
--      four tables: a checklist is archived and restored, never deleted
--      (rule 10), and a version is never deleted.
--
-- The previous image never names these tables.

-- ─── 1) Prisma's DDL ──────────────────────────────────────────────

-- CreateTable
CREATE TABLE "Checklist" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "projectId" TEXT,
    "name" TEXT NOT NULL,
    "currentVersionNumber" INTEGER NOT NULL DEFAULT 1,
    "recipientListId" TEXT,
    "archivedAt" TIMESTAMP(3),
    "archivedByUserId" TEXT,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Checklist_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChecklistVersion" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "checklistId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "contentHash" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChecklistVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChecklistSection" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "sectionKey" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "signOffRequired" BOOLEAN NOT NULL DEFAULT false,
    "defaultSignerUserId" TEXT,
    "contentHash" TEXT NOT NULL,

    CONSTRAINT "ChecklistSection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChecklistCheck" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "sectionId" TEXT NOT NULL,
    "checkKey" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "guidance" TEXT,
    "evidenceRequired" BOOLEAN NOT NULL DEFAULT false,
    "failNeedsWorkItem" BOOLEAN NOT NULL DEFAULT false,
    "notApplicableAllowed" BOOLEAN NOT NULL DEFAULT true,
    "workItemTypeId" TEXT,

    CONSTRAINT "ChecklistCheck_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Checklist_tenantId_projectId_name_idx" ON "Checklist"("tenantId", "projectId", "name");

-- CreateIndex
CREATE INDEX "Checklist_tenantId_recipientListId_idx" ON "Checklist"("tenantId", "recipientListId");

-- CreateIndex
CREATE UNIQUE INDEX "Checklist_id_tenantId_key" ON "Checklist"("id", "tenantId");

-- CreateIndex
CREATE INDEX "ChecklistVersion_tenantId_checklistId_number_idx" ON "ChecklistVersion"("tenantId", "checklistId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "ChecklistVersion_id_tenantId_key" ON "ChecklistVersion"("id", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "ChecklistVersion_id_checklistId_tenantId_key" ON "ChecklistVersion"("id", "checklistId", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "ChecklistVersion_checklistId_number_key" ON "ChecklistVersion"("checklistId", "number");

-- CreateIndex
CREATE INDEX "ChecklistSection_tenantId_versionId_position_idx" ON "ChecklistSection"("tenantId", "versionId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "ChecklistSection_id_versionId_tenantId_key" ON "ChecklistSection"("id", "versionId", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "ChecklistSection_versionId_sectionKey_key" ON "ChecklistSection"("versionId", "sectionKey");

-- CreateIndex
CREATE UNIQUE INDEX "ChecklistSection_versionId_position_key" ON "ChecklistSection"("versionId", "position");

-- CreateIndex
CREATE INDEX "ChecklistCheck_tenantId_versionId_position_idx" ON "ChecklistCheck"("tenantId", "versionId", "position");

-- CreateIndex
CREATE INDEX "ChecklistCheck_tenantId_sectionId_idx" ON "ChecklistCheck"("tenantId", "sectionId");

-- CreateIndex
CREATE UNIQUE INDEX "ChecklistCheck_id_versionId_tenantId_key" ON "ChecklistCheck"("id", "versionId", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "ChecklistCheck_versionId_checkKey_key" ON "ChecklistCheck"("versionId", "checkKey");

-- CreateIndex
CREATE UNIQUE INDEX "ChecklistCheck_versionId_position_key" ON "ChecklistCheck"("versionId", "position");

-- AddForeignKey
ALTER TABLE "Checklist" ADD CONSTRAINT "Checklist_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Checklist" ADD CONSTRAINT "Checklist_projectId_tenantId_fkey" FOREIGN KEY ("projectId", "tenantId") REFERENCES "Project"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Checklist" ADD CONSTRAINT "Checklist_recipientListId_tenantId_fkey" FOREIGN KEY ("recipientListId", "tenantId") REFERENCES "RecipientList"("id", "tenantId") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ChecklistVersion" ADD CONSTRAINT "ChecklistVersion_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChecklistVersion" ADD CONSTRAINT "ChecklistVersion_checklistId_tenantId_fkey" FOREIGN KEY ("checklistId", "tenantId") REFERENCES "Checklist"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChecklistSection" ADD CONSTRAINT "ChecklistSection_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChecklistSection" ADD CONSTRAINT "ChecklistSection_versionId_tenantId_fkey" FOREIGN KEY ("versionId", "tenantId") REFERENCES "ChecklistVersion"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChecklistCheck" ADD CONSTRAINT "ChecklistCheck_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChecklistCheck" ADD CONSTRAINT "ChecklistCheck_sectionId_versionId_tenantId_fkey" FOREIGN KEY ("sectionId", "versionId", "tenantId") REFERENCES "ChecklistSection"("id", "versionId", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;


-- ─── 2) Names, lengths, limits, pairings ──────────────────────────

CREATE UNIQUE INDEX "Checklist_workspace_name"
    ON "Checklist" ("tenantId", "name") WHERE "projectId" IS NULL;
CREATE UNIQUE INDEX "Checklist_project_name"
    ON "Checklist" ("tenantId", "projectId", "name") WHERE "projectId" IS NOT NULL;

ALTER TABLE "Checklist" ADD CONSTRAINT "Checklist_name_length"
    CHECK (char_length("name") BETWEEN 1 AND 200);
ALTER TABLE "Checklist" ADD CONSTRAINT "Checklist_current_version_positive"
    CHECK ("currentVersionNumber" >= 1);
ALTER TABLE "Checklist" ADD CONSTRAINT "Checklist_archived_pair"
    CHECK (("archivedAt" IS NULL) = ("archivedByUserId" IS NULL));

ALTER TABLE "ChecklistVersion" ADD CONSTRAINT "ChecklistVersion_number_positive"
    CHECK ("number" >= 1);
ALTER TABLE "ChecklistVersion" ADD CONSTRAINT "ChecklistVersion_name_length"
    CHECK (char_length("name") BETWEEN 1 AND 200);
ALTER TABLE "ChecklistVersion" ADD CONSTRAINT "ChecklistVersion_content_hash_shape"
    CHECK ("contentHash" ~ '^[0-9a-f]{64}$');

ALTER TABLE "ChecklistSection" ADD CONSTRAINT "ChecklistSection_key_length"
    CHECK (char_length("sectionKey") BETWEEN 1 AND 64);
ALTER TABLE "ChecklistSection" ADD CONSTRAINT "ChecklistSection_position_range"
    CHECK ("position" BETWEEN 0 AND 29);
ALTER TABLE "ChecklistSection" ADD CONSTRAINT "ChecklistSection_title_length"
    CHECK (char_length("title") BETWEEN 1 AND 200);
ALTER TABLE "ChecklistSection" ADD CONSTRAINT "ChecklistSection_signer_needs_sign_off"
    CHECK ("defaultSignerUserId" IS NULL OR "signOffRequired");
ALTER TABLE "ChecklistSection" ADD CONSTRAINT "ChecklistSection_content_hash_shape"
    CHECK ("contentHash" ~ '^[0-9a-f]{64}$');

ALTER TABLE "ChecklistCheck" ADD CONSTRAINT "ChecklistCheck_key_length"
    CHECK (char_length("checkKey") BETWEEN 1 AND 64);
ALTER TABLE "ChecklistCheck" ADD CONSTRAINT "ChecklistCheck_position_range"
    CHECK ("position" BETWEEN 0 AND 299);
ALTER TABLE "ChecklistCheck" ADD CONSTRAINT "ChecklistCheck_title_length"
    CHECK (char_length("title") BETWEEN 1 AND 500);

-- ─── 3) Frozen versions ───────────────────────────────────────────

CREATE OR REPLACE FUNCTION checklist_version_frozen() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        -- A cascade (the checklist's project purged, the workspace deleted) passes.
        IF pg_trigger_depth() > 1 THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION 'A checklist version is never deleted'
            USING ERRCODE = 'check_violation';
    END IF;

    -- The key rotations' re-wrap: one ciphertext for another in the one
    -- encrypted column, every other column unchanged.
    IF TG_TABLE_NAME = 'ChecklistVersion' THEN
        IF NEW."description" IS DISTINCT FROM OLD."description"
           AND OLD."description" ~ '^v[0-9]+:' AND NEW."description" ~ '^v[0-9]+:'
           AND (NEW."id", NEW."tenantId", NEW."checklistId", NEW."number", NEW."name",
                NEW."contentHash", NEW."createdByUserId", NEW."createdAt")
               IS NOT DISTINCT FROM
               (OLD."id", OLD."tenantId", OLD."checklistId", OLD."number", OLD."name",
                OLD."contentHash", OLD."createdByUserId", OLD."createdAt") THEN
            RETURN NEW;
        END IF;
    ELSIF TG_TABLE_NAME = 'ChecklistCheck' THEN
        IF NEW."guidance" IS DISTINCT FROM OLD."guidance"
           AND OLD."guidance" ~ '^v[0-9]+:' AND NEW."guidance" ~ '^v[0-9]+:'
           AND (NEW."id", NEW."tenantId", NEW."versionId", NEW."sectionId", NEW."checkKey",
                NEW."position", NEW."title", NEW."evidenceRequired", NEW."failNeedsWorkItem",
                NEW."notApplicableAllowed", NEW."workItemTypeId")
               IS NOT DISTINCT FROM
               (OLD."id", OLD."tenantId", OLD."versionId", OLD."sectionId", OLD."checkKey",
                OLD."position", OLD."title", OLD."evidenceRequired", OLD."failNeedsWorkItem",
                OLD."notApplicableAllowed", OLD."workItemTypeId") THEN
            RETURN NEW;
        END IF;
    END IF;
    RAISE EXCEPTION 'A checklist version is never changed'
        USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER checklist_version_frozen
    BEFORE UPDATE OR DELETE ON "ChecklistVersion"
    FOR EACH ROW EXECUTE FUNCTION checklist_version_frozen();
CREATE TRIGGER checklist_version_frozen
    BEFORE UPDATE OR DELETE ON "ChecklistSection"
    FOR EACH ROW EXECUTE FUNCTION checklist_version_frozen();
CREATE TRIGGER checklist_version_frozen
    BEFORE UPDATE OR DELETE ON "ChecklistCheck"
    FOR EACH ROW EXECUTE FUNCTION checklist_version_frozen();

-- ─── 4) Zero is never complete ────────────────────────────────────

CREATE OR REPLACE FUNCTION checklist_version_not_empty() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM "ChecklistCheck" c WHERE c."versionId" = NEW."id") THEN
        RAISE EXCEPTION 'CHECKLIST_EMPTY: a checklist version holds at least one check'
            USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (
        SELECT 1 FROM "ChecklistSection" s
        WHERE s."versionId" = NEW."id"
          AND NOT EXISTS (SELECT 1 FROM "ChecklistCheck" c WHERE c."sectionId" = s."id")
    ) THEN
        RAISE EXCEPTION 'SECTION_EMPTY: every section of a checklist version holds at least one check'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER checklist_version_not_empty
    AFTER INSERT ON "ChecklistVersion"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION checklist_version_not_empty();

-- ─── 5) Grants and canonical RLS ──────────────────────────────────

-- No DELETE on any of the four (rule 10, decision 468). The REVOKE is
-- explicit because the database's default privileges grant DELETE on every
-- new table (20261119120000_tenancy_core). UPDATE on the version tables is
-- for the key rotations' re-wrap alone; the trigger refuses the rest.
GRANT SELECT, INSERT, UPDATE ON "Checklist" TO app_user;
REVOKE DELETE, TRUNCATE ON "Checklist" FROM app_user;
GRANT SELECT, INSERT, UPDATE ON "ChecklistVersion" TO app_user;
REVOKE DELETE, TRUNCATE ON "ChecklistVersion" FROM app_user;
GRANT SELECT, INSERT, UPDATE ON "ChecklistSection" TO app_user;
REVOKE DELETE, TRUNCATE ON "ChecklistSection" FROM app_user;
GRANT SELECT, INSERT, UPDATE ON "ChecklistCheck" TO app_user;
REVOKE DELETE, TRUNCATE ON "ChecklistCheck" FROM app_user;

ALTER TABLE "Checklist" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Checklist" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Checklist"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "Checklist"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "Checklist"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "ChecklistVersion" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChecklistVersion" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ChecklistVersion"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ChecklistVersion"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ChecklistVersion"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "ChecklistSection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChecklistSection" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ChecklistSection"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ChecklistSection"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ChecklistSection"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "ChecklistCheck" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChecklistCheck" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ChecklistCheck"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ChecklistCheck"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ChecklistCheck"
    USING (current_setting('role') != 'app_user');
