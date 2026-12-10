-- Sub-phase 4.5b: evidence on a check result (docs/porting/maps/4.5.md,
-- "Attachments (4.4's tables, widened)"; ADR 0017; ADR 0018). Kept apart from
-- the record tables' migration so that the attachment parents change in
-- one small file.
--
-- `AttachmentParent` gained `CHECK_RESULT` in
-- `20270114120000_attachment_parent_check_result`. Here:
--
--   1. `Attachment.checkResultId` (the composite key to `CheckResult`,
--      cascading, with its index) and `FileUpload.checkResultId` (no key, as
--      an upload's other parent columns);
--   2. the two CHECKs that name each parent's columns, replaced: every
--      existing clause gains `"checkResultId" IS NULL`, and a fifth names the
--      new parent. Nothing else of them changes;
--   3. the trigger `check_result_attachment_frozen`: evidence is added or
--      removed only while its record is Started, its result live and its
--      section not signed.
--
-- A file is embedded only on a page (`Attachment_embedded_on_pages`,
-- unchanged), so evidence is always LISTED. Evidence names are not searched
-- (owner decision 477): `search_attachment_names` and its vectors are not
-- touched. Compatible with the previous image: it writes none of the new
-- columns, and its rows satisfy the widened CHECKs. Forward only.

-- ─── 1) Columns ───────────────────────────────────────────────────

ALTER TABLE "Attachment" ADD COLUMN "checkResultId" TEXT;
ALTER TABLE "FileUpload" ADD COLUMN "checkResultId" TEXT;

CREATE INDEX "Attachment_tenantId_checkResultId_idx" ON "Attachment"("tenantId", "checkResultId");

ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_checkResultId_tenantId_fkey" FOREIGN KEY ("checkResultId", "tenantId") REFERENCES "CheckResult"("id", "tenantId") ON DELETE CASCADE ON UPDATE NO ACTION;

-- ─── 2) The parents' columns ──────────────────────────────────────

ALTER TABLE "Attachment" DROP CONSTRAINT "Attachment_parent_columns";
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_parent_columns" CHECK (
    ("parent" = 'WORK_ITEM' AND "workItemId" IS NOT NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL)
    OR ("parent" = 'COMMENT' AND "commentId" IS NOT NULL AND (("workItemId" IS NOT NULL) <> ("pageId" IS NOT NULL)) AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL)
    OR ("parent" = 'PAGE' AND "pageId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL)
    OR ("parent" = 'INTAKE_REQUEST' AND "intakeRequestId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "checkResultId" IS NULL)
    OR ("parent" = 'CHECK_RESULT' AND "checkResultId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL)
);

ALTER TABLE "FileUpload" DROP CONSTRAINT "FileUpload_parent_columns";
ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_parent_columns" CHECK (
    ("parent" = 'WORK_ITEM' AND "workItemId" IS NOT NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL)
    OR ("parent" = 'COMMENT' AND "commentId" IS NOT NULL AND (("workItemId" IS NOT NULL) <> ("pageId" IS NOT NULL)) AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL)
    -- A comment being written (4.4b, and a page's since 4.4c): its draft upload names the item or the page, and no comment yet.
    OR ("parent" = 'COMMENT' AND "commentId" IS NULL AND (("workItemId" IS NOT NULL) <> ("pageId" IS NOT NULL)) AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL)
    OR ("parent" = 'PAGE' AND "pageId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL)
    OR ("parent" = 'INTAKE_REQUEST' AND "intakeRequestId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "checkResultId" IS NULL)
    OR ("parent" = 'CHECK_RESULT' AND "checkResultId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL)
);

-- ─── 3) Evidence is frozen with its result ────────────────────────

CREATE OR REPLACE FUNCTION check_result_attachment_frozen() RETURNS trigger
    LANGUAGE plpgsql AS $$
DECLARE
    w_id text;
    w_status "ChecklistRecordStatus";
    removed_in int;
    section_id text;
BEGIN
    IF NEW."parent" <> 'CHECK_RESULT' THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW."deletedAt" IS NOT DISTINCT FROM OLD."deletedAt" THEN
        RETURN NEW;
    END IF;

    SELECT w."id", w."status", r."removedInVersionNumber", c."sectionId"
    INTO w_id, w_status, removed_in, section_id
    FROM "CheckResult" r
    JOIN "ChecklistRecord" w ON w."id" = r."recordId"
    JOIN "ChecklistCheck" c ON c."id" = r."checkId" AND c."versionId" = r."versionId"
    WHERE r."id" = NEW."checkResultId";

    IF w_status IS DISTINCT FROM 'STARTED' THEN
        RAISE EXCEPTION 'RECORD_FROZEN: evidence changes only on a started record'
            USING ERRCODE = 'check_violation';
    END IF;
    IF removed_in IS NOT NULL THEN
        RAISE EXCEPTION 'RESULT_REMOVED: the evidence of a result a move removed is never changed'
            USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (
        SELECT 1 FROM "ChecklistSignOff" o
        WHERE o."recordId" = w_id AND o."sectionId" = section_id
          AND o."supersededAt" IS NULL AND o."signedAt" IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'SECTION_SIGNED: a signed section''s evidence is never changed'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

-- The function tests the parent itself (no WHEN clause), so the trigger's
-- definition names no enum value.
CREATE TRIGGER check_result_attachment_frozen
    BEFORE INSERT OR UPDATE OF "deletedAt" ON "Attachment"
    FOR EACH ROW EXECUTE FUNCTION check_result_attachment_frozen();
