-- Sub-phase 5.5a: the importer framework (docs/porting/maps/5.5.md, "The
-- model"; docs/imports.md; ADR 0021; owner decisions 719 to 743).
--
-- 1) Six tenant tables: `ImportSource` (a connected source and its encrypted
--    credential, removed and never deleted), `WorkImport` (one import: its
--    scope, mapping, counts and cursor, never deleted), `ImportStagedEntity`
--    (the dry run's encrypted staged copy, purged 30 days after the import
--    ends, decision 731), `ImportedEntity` (one source thing written once,
--    unique by source; kept for the workspace's life), `ImportedChange` (the
--    source's own history of an item, encrypted, decision 730) and
--    `ImportPersonMatch` (decision 728).
-- 2) What Prisma cannot declare: the CHECKs, one import in progress per
--    workspace (decision 740), the grants.
-- 3) The transition record's arrival row (decision 730): the trigger copies a
--    transaction's `app.import_id` onto an INSERT row (`importId`), and the
--    analytics' partial indexes leave such rows out of completions and
--    creations. The record stays the trigger's alone.
--
-- The previous image never reads these tables, and the trigger's new column
-- is NULL whenever no import sets `app.import_id`.

-- ─── 1) Prisma's DDL ─────────────────────────────────────────────
CREATE TYPE "ImportSourceKind" AS ENUM ('JIRA', 'LINEAR', 'CSV');

CREATE TYPE "WorkImportStatus" AS ENUM ('MAPPING', 'CHECKING', 'CHECKED', 'IMPORTING', 'STOPPED', 'FAILED', 'COMPLETED', 'UNDOING', 'UNDONE', 'CANCELLED');

CREATE TYPE "ImportEntityKind" AS ENUM ('PROJECT', 'WORKFLOW_STATE', 'WORK_ITEM_TYPE', 'LABEL', 'CYCLE', 'MILESTONE', 'CUSTOM_FIELD', 'WORK_ITEM', 'COMMENT', 'RELATION', 'WATCHER', 'ATTACHMENT');

CREATE TYPE "ImportEntityOutcome" AS ENUM ('CREATED', 'UPDATED', 'RESTORED', 'UNCHANGED', 'KEPT_EDITED', 'SKIPPED', 'REFUSED', 'FAILED');

CREATE TYPE "ImportPersonMatchBasis" AS ENUM ('EMAIL', 'CHOSEN', 'NOBODY');

ALTER TABLE "WorkItemTransition" ADD COLUMN     "importId" TEXT;

CREATE TABLE "ImportSource" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "kind" "ImportSourceKind" NOT NULL,
    "sourceHost" TEXT NOT NULL,
    "sourceWorkspaceId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "credentialEncrypted" TEXT,
    "credentialHint" TEXT,
    "credentialExpiresAt" TIMESTAMP(3),
    "connectedByUserId" TEXT,
    "lastUsedAt" TIMESTAMP(3),
    "removedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ImportSource_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "WorkImport" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "importSourceId" TEXT,
    "sourceKind" "ImportSourceKind" NOT NULL,
    "status" "WorkImportStatus" NOT NULL DEFAULT 'MAPPING',
    "sourceWorkspaceId" TEXT NOT NULL,
    "scopeEncrypted" TEXT NOT NULL,
    "mappingEncrypted" TEXT,
    "csvFileId" TEXT,
    "dryRunCountsJson" JSONB,
    "outcomeCountsJson" JSONB,
    "cursorJson" JSONB,
    "stagedCount" INTEGER NOT NULL DEFAULT 0,
    "failureCode" TEXT,
    "startedByUserId" TEXT NOT NULL,
    "actingUserId" TEXT NOT NULL,
    "stoppedByUserId" TEXT,
    "checkedAt" TIMESTAMP(3),
    "importStartedAt" TIMESTAMP(3),
    "progressedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "undoneAt" TIMESTAMP(3),
    "undoneByUserId" TEXT,
    "deletionId" TEXT,
    "stagedPurgedAt" TIMESTAMP(3),
    "previousImportId" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkImport_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ImportStagedEntity" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "workImportId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "entityKind" "ImportEntityKind" NOT NULL,
    "sourceEntityId" TEXT NOT NULL,
    "payloadEncrypted" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "outcome" "ImportEntityOutcome",
    "outcomeCode" TEXT,

    CONSTRAINT "ImportStagedEntity_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ImportedEntity" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "sourceKind" "ImportSourceKind" NOT NULL,
    "sourceWorkspaceId" TEXT NOT NULL,
    "entityKind" "ImportEntityKind" NOT NULL,
    "sourceEntityId" TEXT NOT NULL,
    "sourceKey" TEXT,
    "islestoneId" TEXT NOT NULL,
    "firstImportId" TEXT NOT NULL,
    "lastImportId" TEXT NOT NULL,
    "importedVersion" INTEGER,
    "contentHash" TEXT NOT NULL,
    "undoneAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ImportedEntity_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ImportedChange" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "workItemId" TEXT NOT NULL,
    "workImportId" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "changeEncrypted" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ImportedChange_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ImportPersonMatch" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "workImportId" TEXT NOT NULL,
    "sourceUserId" TEXT NOT NULL,
    "displayNameEncrypted" TEXT NOT NULL,
    "sourceEmailHash" TEXT,
    "basis" "ImportPersonMatchBasis" NOT NULL,
    "matchedUserId" TEXT,
    "decidedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ImportPersonMatch_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ImportSource_tenantId_createdAt_idx" ON "ImportSource"("tenantId", "createdAt");

CREATE INDEX "ImportSource_tenantId_connectedByUserId_idx" ON "ImportSource"("tenantId", "connectedByUserId");

CREATE UNIQUE INDEX "ImportSource_id_tenantId_key" ON "ImportSource"("id", "tenantId");

CREATE INDEX "WorkImport_tenantId_createdAt_idx" ON "WorkImport"("tenantId", "createdAt");

CREATE INDEX "WorkImport_tenantId_importSourceId_idx" ON "WorkImport"("tenantId", "importSourceId");

CREATE INDEX "WorkImport_status_progressedAt_idx" ON "WorkImport"("status", "progressedAt");

CREATE UNIQUE INDEX "WorkImport_id_tenantId_key" ON "WorkImport"("id", "tenantId");

CREATE INDEX "ImportStagedEntity_tenantId_workImportId_outcome_ordinal_idx" ON "ImportStagedEntity"("tenantId", "workImportId", "outcome", "ordinal");

CREATE UNIQUE INDEX "ImportStagedEntity_tenantId_workImportId_ordinal_key" ON "ImportStagedEntity"("tenantId", "workImportId", "ordinal");

CREATE UNIQUE INDEX "ImportStagedEntity_tenantId_workImportId_entityKind_sourceE_key" ON "ImportStagedEntity"("tenantId", "workImportId", "entityKind", "sourceEntityId");

CREATE INDEX "ImportedEntity_tenantId_lastImportId_entityKind_idx" ON "ImportedEntity"("tenantId", "lastImportId", "entityKind");

-- CreateIndex
CREATE INDEX "ImportedEntity_tenantId_firstImportId_entityKind_id_idx" ON "ImportedEntity"("tenantId", "firstImportId", "entityKind", "id");

CREATE INDEX "ImportedEntity_tenantId_islestoneId_idx" ON "ImportedEntity"("tenantId", "islestoneId");

CREATE UNIQUE INDEX "ImportedEntity_tenantId_sourceKind_sourceWorkspaceId_entity_key" ON "ImportedEntity"("tenantId", "sourceKind", "sourceWorkspaceId", "entityKind", "sourceEntityId");

CREATE INDEX "ImportedChange_tenantId_workItemId_occurredAt_idx" ON "ImportedChange"("tenantId", "workItemId", "occurredAt");

CREATE INDEX "ImportedChange_tenantId_workImportId_idx" ON "ImportedChange"("tenantId", "workImportId");

CREATE UNIQUE INDEX "ImportPersonMatch_tenantId_workImportId_sourceUserId_key" ON "ImportPersonMatch"("tenantId", "workImportId", "sourceUserId");

ALTER TABLE "ImportSource" ADD CONSTRAINT "ImportSource_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WorkImport" ADD CONSTRAINT "WorkImport_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WorkImport" ADD CONSTRAINT "WorkImport_importSourceId_tenantId_fkey" FOREIGN KEY ("importSourceId", "tenantId") REFERENCES "ImportSource"("id", "tenantId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ImportStagedEntity" ADD CONSTRAINT "ImportStagedEntity_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ImportStagedEntity" ADD CONSTRAINT "ImportStagedEntity_workImportId_tenantId_fkey" FOREIGN KEY ("workImportId", "tenantId") REFERENCES "WorkImport"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ImportedEntity" ADD CONSTRAINT "ImportedEntity_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ImportedChange" ADD CONSTRAINT "ImportedChange_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ImportedChange" ADD CONSTRAINT "ImportedChange_workItemId_tenantId_fkey" FOREIGN KEY ("workItemId", "tenantId") REFERENCES "WorkItem"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ImportPersonMatch" ADD CONSTRAINT "ImportPersonMatch_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ImportPersonMatch" ADD CONSTRAINT "ImportPersonMatch_workImportId_tenantId_fkey" FOREIGN KEY ("workImportId", "tenantId") REFERENCES "WorkImport"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── 2) What Prisma cannot declare ────────────────────────────────

-- A source's label is 1 to 100 characters; its credential is ciphertext
-- while the source is live and gone once it is removed (decision 722: removed
-- by a person, by the connecting person's removal, or after 30 days unused).
ALTER TABLE "ImportSource" ADD CONSTRAINT "ImportSource_label_length"
    CHECK (char_length("label") BETWEEN 1 AND 100);
ALTER TABLE "ImportSource" ADD CONSTRAINT "ImportSource_credential_live"
    CHECK (("removedAt" IS NULL) = ("credentialEncrypted" IS NOT NULL)
        AND ("credentialEncrypted" IS NULL OR "credentialEncrypted" ~ '^v[12]:'));
CREATE UNIQUE INDEX "ImportSource_one_live_per_source" ON "ImportSource"("tenantId", "kind", "sourceWorkspaceId")
    WHERE "removedAt" IS NULL;

-- An import's scope and mapping are ciphertext; its counts and cursor are
-- objects of numbers and names (never a source value); a failure carries its
-- code exactly while FAILED; a completed import has its time.
ALTER TABLE "WorkImport" ADD CONSTRAINT "WorkImport_encrypted"
    CHECK ("scopeEncrypted" ~ '^v[12]:' AND ("mappingEncrypted" IS NULL OR "mappingEncrypted" ~ '^v[12]:'));
ALTER TABLE "WorkImport" ADD CONSTRAINT "WorkImport_json_objects"
    CHECK (("dryRunCountsJson" IS NULL OR jsonb_typeof("dryRunCountsJson") = 'object')
        AND ("outcomeCountsJson" IS NULL OR jsonb_typeof("outcomeCountsJson") = 'object')
        AND ("cursorJson" IS NULL OR jsonb_typeof("cursorJson") = 'object'));
ALTER TABLE "WorkImport" ADD CONSTRAINT "WorkImport_failure_code"
    CHECK (("status" = 'FAILED') = ("failureCode" IS NOT NULL)
        AND ("failureCode" IS NULL OR "failureCode" ~ '^[A-Z][A-Z0-9_]{1,63}$'));
ALTER TABLE "WorkImport" ADD CONSTRAINT "WorkImport_completed_time"
    CHECK ("status" NOT IN ('COMPLETED', 'UNDOING', 'UNDONE') OR "completedAt" IS NOT NULL);
ALTER TABLE "WorkImport" ADD CONSTRAINT "WorkImport_csv_file"
    CHECK ("csvFileId" IS NULL OR "csvFileId" ~ '^[a-z0-9]{20,40}$');
ALTER TABLE "WorkImport" ADD CONSTRAINT "WorkImport_staged_count"
    CHECK ("stagedCount" BETWEEN 0 AND 1000000);
-- Decision 740: one import of a workspace checks, imports or is undone at a time.
CREATE UNIQUE INDEX "WorkImport_one_in_progress" ON "WorkImport"("tenantId")
    WHERE "status" IN ('CHECKING', 'IMPORTING', 'UNDOING');

-- A staged row's payload is ciphertext and its hash a SHA-256.
ALTER TABLE "ImportStagedEntity" ADD CONSTRAINT "ImportStagedEntity_shape"
    CHECK ("ordinal" >= 0 AND "payloadEncrypted" ~ '^v[12]:' AND "contentHash" ~ '^[0-9a-f]{64}$'
        AND ("outcomeCode" IS NULL OR "outcomeCode" ~ '^[A-Z][A-Z0-9_]{1,63}$'));

ALTER TABLE "ImportedEntity" ADD CONSTRAINT "ImportedEntity_shape"
    CHECK ("contentHash" ~ '^[0-9a-f]{64}$' AND char_length("sourceEntityId") BETWEEN 1 AND 512
        AND ("sourceKey" IS NULL OR char_length("sourceKey") <= 64)
        AND ("importedVersion" IS NULL OR "importedVersion" >= 1));

ALTER TABLE "ImportedChange" ADD CONSTRAINT "ImportedChange_encrypted"
    CHECK ("changeEncrypted" ~ '^v[12]:' AND "ordinal" >= 0);

-- Nobody names no member; a match by address or by choice names one.
ALTER TABLE "ImportPersonMatch" ADD CONSTRAINT "ImportPersonMatch_basis"
    CHECK (("basis" = 'NOBODY') = ("matchedUserId" IS NULL)
        AND "displayNameEncrypted" ~ '^v[12]:'
        AND ("sourceEmailHash" IS NULL OR char_length("sourceEmailHash") BETWEEN 16 AND 128));

-- ─── 3) The arrival row (decision 730) ────────────────────────────
--
-- 3.6a's function with one column added: on an INSERT, the transaction's
-- `app.import_id` (set by the import's chunk with `set_config(…, true)`),
-- NULL when unset or empty; never on an update, so a change made in
-- Islestone after the import is recorded as any change is.
CREATE OR REPLACE FUNCTION work_item_transition_record()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    from_category "WorkflowStateCategory" := NULL;
    import_id TEXT := NULL;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        from_category := OLD."stateCategory";
    ELSE
        import_id := NULLIF(current_setting('app.import_id', true), '');
    END IF;
    INSERT INTO "WorkItemTransition"
        ("tenantId", "workItemId", "projectId", "teamId", "stateId", "stateCategory", "fromStateCategory", "cycleId", "milestoneId",
         "waitingOnUserId", "estimatePoints", "estimateMinutes", "deleted", "at", "importId")
    VALUES
        (NEW."tenantId", NEW."id", NEW."projectId", NEW."teamId", NEW."stateId", NEW."stateCategory", from_category,
         NEW."cycleId", NEW."milestoneId", NEW."waitingOnUserId", NEW."estimatePoints", NEW."estimateMinutes",
         NEW."deletedAt" IS NOT NULL, clock_timestamp() AT TIME ZONE 'UTC', import_id);
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION work_item_transition_record() FROM PUBLIC;

-- Completions and creations leave the arrival rows out: an imported item is
-- never created, started or completed by its arrival. Every reader spells
-- the predicates exactly (`WorkItemTransitionRepository`).
DROP INDEX "WorkItemTransition_completions";
CREATE INDEX "WorkItemTransition_completions" ON "WorkItemTransition"("tenantId", "projectId", "at")
    WHERE "stateCategory" = 'DONE' AND "fromStateCategory" IS DISTINCT FROM 'DONE' AND "importId" IS NULL;
DROP INDEX "WorkItemTransition_creations";
CREATE INDEX "WorkItemTransition_creations" ON "WorkItemTransition"("tenantId", "projectId", "at")
    WHERE "fromStateCategory" IS NULL AND "importId" IS NULL;

-- ─── 4) Grants and row-level security ─────────────────────────────
-- No DELETE on a source, an import or an imported entity: a source is
-- removed (its credential destroyed), an import is history, and an imported
-- entity is what keeps a source thing from being written twice. Staged rows
-- are purged; imported changes go only with their item; person matches are
-- replaced when the mapping changes. An imported change is written once:
-- `app_user` holds UPDATE on its one encrypted column alone, for the key
-- rotations' re-wrap, and the trigger below admits nothing else.
GRANT SELECT, INSERT, UPDATE ON "ImportSource", "WorkImport", "ImportedEntity" TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON "ImportStagedEntity", "ImportPersonMatch" TO app_user;
GRANT SELECT, INSERT ON "ImportedChange" TO app_user;
REVOKE UPDATE, DELETE, TRUNCATE ON "ImportedChange" FROM app_user;
GRANT UPDATE ("changeEncrypted") ON "ImportedChange" TO app_user;
REVOKE DELETE, TRUNCATE ON "ImportSource", "WorkImport", "ImportedEntity" FROM app_user;
REVOKE TRUNCATE ON "ImportStagedEntity", "ImportPersonMatch" FROM app_user;

ALTER TABLE "ImportSource" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ImportSource" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ImportSource"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ImportSource"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ImportSource"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "WorkImport" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WorkImport" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "WorkImport"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "WorkImport"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "WorkImport"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "ImportStagedEntity" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ImportStagedEntity" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ImportStagedEntity"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ImportStagedEntity"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ImportStagedEntity"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "ImportedEntity" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ImportedEntity" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ImportedEntity"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ImportedEntity"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ImportedEntity"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "ImportedChange" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ImportedChange" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ImportedChange"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ImportedChange"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ImportedChange"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "ImportPersonMatch" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ImportPersonMatch" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ImportPersonMatch"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ImportPersonMatch"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ImportPersonMatch"
    USING (current_setting('role') != 'app_user');

-- Both import bells are in-app only (decision 734).
ALTER TABLE "NotificationPreference" DROP CONSTRAINT "NotificationPreference_in_app_only_types";
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_in_app_only_types"
    CHECK ("type" NOT IN ('CALENDAR_CHANGE_NOT_APPLIED', 'TIME_OFF_CHANGED_BY_OTHER', 'FILE_QUARANTINED', 'FILE_UNCHECKED', 'AUTOMATION_RULE_HELD', 'AUTOMATION_LIMIT_REACHED', 'AUTOMATION_AUTHOR_LEFT', 'API_KEY_REVOKED', 'WEBHOOK_HELD', 'EMAIL_COMMENT_NOT_POSTED', 'IMPORT_COMPLETED', 'IMPORT_FAILED') OR "emailDelivery" = 'OFF');

-- An imported change is the source's history: never changed, for any writer,
-- but the key rotations' re-wrap (one ciphertext for another in
-- "changeEncrypted", every other column unchanged). A delete goes only with
-- its item or workspace (a cascade).
CREATE OR REPLACE FUNCTION imported_change_write_once() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF pg_trigger_depth() > 1 THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION 'An imported change is never deleted'
            USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."changeEncrypted" IS DISTINCT FROM OLD."changeEncrypted"
       AND OLD."changeEncrypted" ~ '^v[0-9]+:' AND NEW."changeEncrypted" ~ '^v[0-9]+:'
       AND (NEW."id", NEW."tenantId", NEW."workItemId", NEW."workImportId", NEW."occurredAt", NEW."ordinal", NEW."createdAt")
           IS NOT DISTINCT FROM
           (OLD."id", OLD."tenantId", OLD."workItemId", OLD."workImportId", OLD."occurredAt", OLD."ordinal", OLD."createdAt") THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'An imported change is never changed'
        USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER imported_change_write_once
    BEFORE UPDATE OR DELETE ON "ImportedChange"
    FOR EACH ROW EXECUTE FUNCTION imported_change_write_once();
