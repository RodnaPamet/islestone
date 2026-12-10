-- Sub-phase 4.4a: files, storage and the check (docs/porting/maps/4.4.md, "The
-- model (4.4a)"; ADR 0017; owner decisions 448 to 465; docs/files.md).
--
-- 1) Prisma's DDL: StoredFile, Attachment, FileUpload, TenantFileUsage,
--    TenantFileSettings and StoredFileRemoval, their tenant-leading indexes and
--    their keys. An attachment's parent keys cascade on the parent's purge; its
--    stored file is NO ACTION, so a plain delete of a named file is refused
--    while a workspace's cascade passes.
-- 2) What Prisma cannot declare: the CHECKs (the parent's columns per kind, the
--    storage key derived from the row, the check's outcome columns, the
--    allowance all-or-none, the names held to a ciphertext shape, the counters
--    and limits).
-- 3) `stored_file_write_once`: the key, hash, type and byte count are written
--    once; the allowance's one move from held/ to files/ passes, and so do the
--    key rotations' re-wraps of the encrypted names (not watched).
-- 4) `stored_file_removal_record`: every deleted stored file's objects are
--    queued in StoredFileRemoval by an AFTER DELETE trigger, SECURITY DEFINER,
--    so a cascade (a workspace's deletion) records them too.
-- 5) Grants and the canonical RLS. app_user never deletes the usage or the
--    settings row and holds only SELECT and DELETE on the removal queue.
--
-- The tables are this image's own: the previous image never reads them.

-- ─── 1) Prisma's DDL ─────────────────────────────────────────────
-- CreateTable
CREATE TABLE "StoredFile" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "storageKey" TEXT,
    "provider" "StorageProvider" NOT NULL,
    "fileName" TEXT NOT NULL,
    "contentType" TEXT,
    "byteCount" BIGINT NOT NULL,
    "sha256" TEXT,
    "check" "FileCheck" NOT NULL DEFAULT 'PENDING',
    "checkEngine" TEXT,
    "checkedAt" TIMESTAMP(3),
    "checkAttempts" INTEGER NOT NULL DEFAULT 0,
    "nextCheckAt" TIMESTAMP(3),
    "allowedAt" TIMESTAMP(3),
    "allowedByUserId" TEXT,
    "allowReason" TEXT,
    "thumbnailKey" TEXT,
    "previewKey" TEXT,
    "imageWidth" INTEGER,
    "imageHeight" INTEGER,
    "uploadedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoredFile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Attachment" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "storedFileId" TEXT NOT NULL,
    "parent" "AttachmentParent" NOT NULL,
    "workItemId" TEXT,
    "commentId" TEXT,
    "pageId" TEXT,
    "intakeRequestId" TEXT,
    "placement" "AttachmentPlacement" NOT NULL DEFAULT 'LISTED',
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),
    "deletionId" TEXT,

    CONSTRAINT "Attachment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FileUpload" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "uploadedByUserId" TEXT NOT NULL,
    "parent" "AttachmentParent" NOT NULL,
    "workItemId" TEXT,
    "commentId" TEXT,
    "pageId" TEXT,
    "intakeRequestId" TEXT,
    "placement" "AttachmentPlacement" NOT NULL DEFAULT 'LISTED',
    "fileName" TEXT NOT NULL,
    "byteCount" BIGINT NOT NULL,
    "completedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "storedFileId" TEXT,
    "failure" "FileUploadFailure",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FileUpload_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TenantFileUsage" (
    "tenantId" TEXT NOT NULL,
    "byteCount" BIGINT NOT NULL DEFAULT 0,
    "reservedByteCount" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenantFileUsage_pkey" PRIMARY KEY ("tenantId")
);

-- CreateTable
CREATE TABLE "TenantFileSettings" (
    "tenantId" TEXT NOT NULL,
    "maxFileBytes" BIGINT,
    "maxWorkspaceBytes" BIGINT,
    "attachmentsOn" BOOLEAN NOT NULL DEFAULT true,
    "intakeEmailAttachments" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenantFileSettings_pkey" PRIMARY KEY ("tenantId")
);

-- CreateTable
CREATE TABLE "StoredFileRemoval" (
    "id" BIGSERIAL NOT NULL,
    "tenantId" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "provider" "StorageProvider" NOT NULL,
    "enqueuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StoredFileRemoval_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StoredFile_check_nextCheckAt_idx" ON "StoredFile"("check", "nextCheckAt");

-- CreateIndex
CREATE INDEX "StoredFile_tenantId_uploadedByUserId_idx" ON "StoredFile"("tenantId", "uploadedByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "StoredFile_id_tenantId_key" ON "StoredFile"("id", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "StoredFile_tenantId_storageKey_key" ON "StoredFile"("tenantId", "storageKey");

-- CreateIndex
CREATE INDEX "Attachment_tenantId_workItemId_createdAt_idx" ON "Attachment"("tenantId", "workItemId", "createdAt");

-- CreateIndex
CREATE INDEX "Attachment_tenantId_commentId_idx" ON "Attachment"("tenantId", "commentId");

-- CreateIndex
CREATE INDEX "Attachment_tenantId_pageId_placement_idx" ON "Attachment"("tenantId", "pageId", "placement");

-- CreateIndex
CREATE INDEX "Attachment_tenantId_intakeRequestId_idx" ON "Attachment"("tenantId", "intakeRequestId");

-- CreateIndex
CREATE INDEX "Attachment_tenantId_storedFileId_idx" ON "Attachment"("tenantId", "storedFileId");

-- CreateIndex
CREATE INDEX "Attachment_tenantId_deletedAt_idx" ON "Attachment"("tenantId", "deletedAt");

-- CreateIndex
CREATE INDEX "FileUpload_tenantId_storedFileId_idx" ON "FileUpload"("tenantId", "storedFileId");

-- CreateIndex
CREATE INDEX "FileUpload_tenantId_uploadedByUserId_idx" ON "FileUpload"("tenantId", "uploadedByUserId");

-- CreateIndex
CREATE INDEX "FileUpload_completedAt_idx" ON "FileUpload"("completedAt");

-- CreateIndex
CREATE INDEX "StoredFileRemoval_tenantId_enqueuedAt_idx" ON "StoredFileRemoval"("tenantId", "enqueuedAt");

-- AddForeignKey
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_storedFileId_tenantId_fkey" FOREIGN KEY ("storedFileId", "tenantId") REFERENCES "StoredFile"("id", "tenantId") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_workItemId_tenantId_fkey" FOREIGN KEY ("workItemId", "tenantId") REFERENCES "WorkItem"("id", "tenantId") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_commentId_workItemId_tenantId_fkey" FOREIGN KEY ("commentId", "workItemId", "tenantId") REFERENCES "Comment"("id", "workItemId", "tenantId") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_commentId_pageId_tenantId_fkey" FOREIGN KEY ("commentId", "pageId", "tenantId") REFERENCES "Comment"("id", "pageId", "tenantId") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_pageId_tenantId_fkey" FOREIGN KEY ("pageId", "tenantId") REFERENCES "Page"("id", "tenantId") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_intakeRequestId_tenantId_fkey" FOREIGN KEY ("intakeRequestId", "tenantId") REFERENCES "IntakeRequest"("id", "tenantId") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_storedFileId_tenantId_fkey" FOREIGN KEY ("storedFileId", "tenantId") REFERENCES "StoredFile"("id", "tenantId") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "TenantFileUsage" ADD CONSTRAINT "TenantFileUsage_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TenantFileSettings" ADD CONSTRAINT "TenantFileSettings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── 2) What Prisma cannot declare ────────────────────────────────

-- A stored file's bytes: at least one (an empty upload makes no file).
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_byte_count_positive" CHECK ("byteCount" > 0);
-- The hash is hex SHA-256.
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_sha256_hex"
    CHECK ("sha256" IS NULL OR "sha256" ~ '^[0-9a-f]{64}$');
-- PENDING has no outcome yet; every other check has all of it.
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_check_outcome" CHECK (
    ("check" = 'PENDING' AND "storageKey" IS NULL AND "sha256" IS NULL AND "contentType" IS NULL
        AND "checkEngine" IS NULL AND "checkedAt" IS NULL)
    OR ("check" <> 'PENDING' AND "storageKey" IS NOT NULL AND "sha256" IS NOT NULL AND "contentType" IS NOT NULL
        AND "checkEngine" IS NOT NULL AND "checkedAt" IS NOT NULL AND "nextCheckAt" IS NULL)
);
-- The key is derived from the row and names nothing a person typed:
-- tenants/<tenantId>/files/<yyyy>/<mm>/<id> for a CLEAN or allowed file, the
-- same under held/ for a QUARANTINED or UNCHECKED one (decisions 462, 463).
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_storage_key_derived" CHECK (
    "storageKey" IS NULL
    OR "storageKey" = 'tenants/' || "tenantId"
        || CASE WHEN "check" = 'CLEAN' OR "allowedAt" IS NOT NULL THEN '/files/' ELSE '/held/' END
        || to_char("createdAt", 'YYYY/MM') || '/' || "id"
);
-- An allowance: all three or none, and only of a held file.
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_allowance_whole" CHECK (
    ("allowedAt" IS NULL AND "allowedByUserId" IS NULL AND "allowReason" IS NULL)
    OR ("allowedAt" IS NOT NULL AND "allowedByUserId" IS NOT NULL AND "allowReason" IS NOT NULL
        AND "check" IN ('QUARANTINED', 'UNCHECKED'))
);
-- The names are personal data (a file can name a person): only ever stored as
-- the encryption extension's envelope, never in plaintext.
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_file_name_ciphertext" CHECK ("fileName" ~ '^v[12]:');
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_allow_reason_ciphertext"
    CHECK ("allowReason" IS NULL OR "allowReason" ~ '^v[12]:');
-- Derived objects only for a CLEAN file, under the derived/ prefix (4.4b).
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_derived_clean_only" CHECK (
    ("thumbnailKey" IS NULL AND "previewKey" IS NULL AND "imageWidth" IS NULL AND "imageHeight" IS NULL)
    OR "check" = 'CLEAN'
);
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_derived_keys" CHECK (
    ("thumbnailKey" IS NULL OR starts_with("thumbnailKey", 'tenants/' || "tenantId" || '/derived/'))
    AND ("previewKey" IS NULL OR starts_with("previewKey", 'tenants/' || "tenantId" || '/derived/'))
);
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_image_dimensions" CHECK (
    ("imageWidth" IS NULL OR "imageWidth" > 0) AND ("imageHeight" IS NULL OR "imageHeight" > 0)
);
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_check_attempts" CHECK ("checkAttempts" BETWEEN 0 AND 100);

-- An attachment's parent: the columns each kind sets, the rest NULL. A
-- comment's attachment also names the comment's item or page, so the key
-- (commentId, workItemId | pageId, tenantId) holds it to its comment's parent.
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_parent_columns" CHECK (
    ("parent" = 'WORK_ITEM' AND "workItemId" IS NOT NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL)
    OR ("parent" = 'COMMENT' AND "commentId" IS NOT NULL AND (("workItemId" IS NOT NULL) <> ("pageId" IS NOT NULL)) AND "intakeRequestId" IS NULL)
    OR ("parent" = 'PAGE' AND "pageId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "intakeRequestId" IS NULL)
    OR ("parent" = 'INTAKE_REQUEST' AND "intakeRequestId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL)
);
-- Only a page's (or canvas's) content embeds a file (4.4c).
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_embedded_on_pages" CHECK ("placement" = 'LISTED' OR "parent" = 'PAGE');
-- A soft delete names its group.
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_deletion_group" CHECK (("deletedAt" IS NULL) = ("deletionId" IS NULL));

-- An upload's intended parent, as an attachment's.
ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_parent_columns" CHECK (
    ("parent" = 'WORK_ITEM' AND "workItemId" IS NOT NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL)
    OR ("parent" = 'COMMENT' AND "commentId" IS NOT NULL AND (("workItemId" IS NOT NULL) <> ("pageId" IS NOT NULL)) AND "intakeRequestId" IS NULL)
    OR ("parent" = 'PAGE' AND "pageId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "intakeRequestId" IS NULL)
    OR ("parent" = 'INTAKE_REQUEST' AND "intakeRequestId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL)
);
ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_embedded_on_pages" CHECK ("placement" = 'LISTED' OR "parent" = 'PAGE');
ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_byte_count_positive" CHECK ("byteCount" > 0);
ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_file_name_ciphertext" CHECK ("fileName" ~ '^v[12]:');
-- A refused upload made no file; a held one (QUARANTINED, UNCHECKED) names
-- the file the check held, so its uploader can be told which.
ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_failure_or_file" CHECK (
    "failure" IS NULL
    OR ("failure" IN ('QUARANTINED', 'UNCHECKED') AND "storedFileId" IS NOT NULL)
    OR ("failure" NOT IN ('QUARANTINED', 'UNCHECKED') AND "storedFileId" IS NULL)
);

-- The counters never go below zero.
ALTER TABLE "TenantFileUsage" ADD CONSTRAINT "TenantFileUsage_counts_non_negative"
    CHECK ("byteCount" >= 0 AND "reservedByteCount" >= 0);

-- A workspace's limits: positive, and the per-file one within the total. The
-- deployment's ceilings are read at write time by the usecase (they live in
-- the environment, which a CHECK cannot read); a ceiling lowered later wins at
-- read time (decision 453).
ALTER TABLE "TenantFileSettings" ADD CONSTRAINT "TenantFileSettings_limits_positive"
    CHECK (("maxFileBytes" IS NULL OR "maxFileBytes" > 0) AND ("maxWorkspaceBytes" IS NULL OR "maxWorkspaceBytes" > 0));
ALTER TABLE "TenantFileSettings" ADD CONSTRAINT "TenantFileSettings_file_within_total"
    CHECK ("maxFileBytes" IS NULL OR "maxWorkspaceBytes" IS NULL OR "maxFileBytes" <= "maxWorkspaceBytes");
ALTER TABLE "TenantFileSettings" ADD CONSTRAINT "TenantFileSettings_version_positive" CHECK ("version" >= 1);

-- ─── 3) Write-once ─────────────────────────────────────────────────
--
-- What a file IS never changes once known: its bytes (count and hash), its
-- detected type, its key, its provider, who uploaded it, its id and time (the
-- key is derived from them). The check leaves PENDING once and never moves
-- again; an allowance is one-way. The one move of a key is an allowance's
-- held/ → files/ (the CHECK above derives both). The encrypted names are not
-- watched, so the key rotations' re-wrap passes.
CREATE OR REPLACE FUNCTION stored_file_write_once()
RETURNS trigger
LANGUAGE plpgsql
AS $$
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
    IF OLD."check" <> 'PENDING' AND NEW."check" IS DISTINCT FROM OLD."check" THEN
        RAISE EXCEPTION 'StoredFile: a finished check never changes'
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
        AND NOT (OLD."allowedAt" IS NULL AND NEW."allowedAt" IS NOT NULL
                 AND position('/held/' IN OLD."storageKey") > 0
                 AND NEW."storageKey" = replace(OLD."storageKey", '/held/', '/files/')) THEN
        RAISE EXCEPTION 'StoredFile: a key is written once (an allowance moves held/ to files/)'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER stored_file_write_once
    BEFORE UPDATE ON "StoredFile"
    FOR EACH ROW EXECUTE FUNCTION stored_file_write_once();

-- ─── 4) The removal queue ─────────────────────────────────────────
--
-- Written only here: every path that deletes a stored file, a cascade
-- included, records its objects, one row per key. A PENDING file has no key
-- yet, but its check may have written the object before a crash: both keys
-- its row derives (files/ and held/) are recorded, and deleting one that does
-- not exist is a no-op for the drain. DEFINER with a pinned search_path, as
-- `work_item_transition_record`: the insert runs as the function's owner, so
-- app_user needs no INSERT on the queue.
CREATE OR REPLACE FUNCTION stored_file_removal_record()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    stem TEXT := 'tenants/' || OLD."tenantId";
    tail TEXT := to_char(OLD."createdAt", 'YYYY/MM') || '/' || OLD."id";
BEGIN
    INSERT INTO "StoredFileRemoval" ("tenantId", "storageKey", "provider", "enqueuedAt")
    SELECT OLD."tenantId", k, OLD."provider", clock_timestamp() AT TIME ZONE 'UTC'
    FROM unnest(
        CASE WHEN OLD."storageKey" IS NOT NULL THEN ARRAY[OLD."storageKey"]
             ELSE ARRAY[stem || '/files/' || tail, stem || '/held/' || tail] END
        || ARRAY[OLD."thumbnailKey", OLD."previewKey"]
    ) AS k
    WHERE k IS NOT NULL;
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION stored_file_removal_record() FROM PUBLIC;

CREATE TRIGGER stored_file_removal_record
    AFTER DELETE ON "StoredFile"
    FOR EACH ROW EXECUTE FUNCTION stored_file_removal_record();

-- ─── 5) Grants and RLS ─────────────────────────────────────────────
GRANT SELECT, INSERT, UPDATE, DELETE ON "StoredFile" TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON "Attachment" TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON "FileUpload" TO app_user;
GRANT SELECT, INSERT, UPDATE ON "TenantFileUsage" TO app_user;
GRANT SELECT, INSERT, UPDATE ON "TenantFileSettings" TO app_user;
GRANT SELECT, DELETE ON "StoredFileRemoval" TO app_user;
-- Explicit, because the database's default privileges may grant a new table
-- to app_user: the counter and the settings row are never deleted by a
-- request (the workspace's cascade runs as the owner), and only the trigger
-- writes the queue.
REVOKE DELETE, TRUNCATE ON "TenantFileUsage", "TenantFileSettings" FROM app_user;
REVOKE INSERT, UPDATE, TRUNCATE ON "StoredFileRemoval" FROM app_user;
REVOKE ALL ON SEQUENCE "StoredFileRemoval_id_seq" FROM app_user;

ALTER TABLE "StoredFile" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "StoredFile" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "StoredFile"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "StoredFile"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "StoredFile"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "Attachment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Attachment" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Attachment"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "Attachment"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "Attachment"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "FileUpload" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FileUpload" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "FileUpload"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "FileUpload"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "FileUpload"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "TenantFileUsage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TenantFileUsage" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TenantFileUsage"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "TenantFileUsage"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "TenantFileUsage"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "TenantFileSettings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TenantFileSettings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TenantFileSettings"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "TenantFileSettings"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "TenantFileSettings"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "StoredFileRemoval" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "StoredFileRemoval" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "StoredFileRemoval"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "StoredFileRemoval"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "StoredFileRemoval"
    USING (current_setting('role') != 'app_user');
