-- Sub-phase 4.5c: a completed checklist record's PDF and its sending
-- (docs/porting/maps/4.5.md, "The outbox's attachment reference", "The PDF"
-- and "Notifications and sending the PDF"; ADR 0017; ADR 0018; owner
-- decisions 474 and 475).
--
-- `AttachmentParent` gained `CHECKLIST_RECORD`, `AttachmentPlacement`
-- `GENERATED`, `NotificationType` and `EmailNotificationType`
-- `CHECKLIST_RECORD_COMPLETED`, each in its own migration before this one.
-- Here:
--
--   1. `Attachment.checklistRecordId` (the composite key to `ChecklistRecord`,
--      cascading, with its index) and `FileUpload.checklistRecordId` (no key,
--      as an upload's other parent columns); at most one live GENERATED
--      attachment a record (a partial unique); the PDF sweep's two partial
--      indexes;
--   2. the two CHECKs that name each parent's columns, replaced: every
--      existing clause gains `"checklistRecordId" IS NULL`, and a sixth names
--      the new parent. Nothing else of them changes;
--   3. the placement CHECKs, replaced: EMBEDDED only on a page (unchanged),
--      GENERATED only on a checklist record, and a checklist record's file is
--      always GENERATED;
--   4. `Attachment`'s `(id, tenantId)` unique, which the outbox's key names;
--   5. `NotificationOutbox.attachmentId`: `(attachmentId, tenantId)` →
--      `Attachment`, `ON DELETE SET NULL ("attachmentId")`, allowed only on
--      the `CHECKLIST_RECORD_COMPLETED` email (a CHECK) and naming only a
--      checklist record's file (a trigger, the backstop to the usecase's own
--      assertion);
--   6. the preference CHECKs: the type joins the immediate types, and no
--      member may take it daily (a digest carries no attachment).
--
-- Compatible with the previous image: it writes none of the new columns, its
-- rows satisfy the widened CHECKs, and its outbox rows name no attachment.
-- Forward only.

-- ─── 1) Columns ───────────────────────────────────────────────────

ALTER TABLE "Attachment" ADD COLUMN "checklistRecordId" TEXT;
ALTER TABLE "FileUpload" ADD COLUMN "checklistRecordId" TEXT;

CREATE INDEX "Attachment_tenantId_checklistRecordId_idx" ON "Attachment"("tenantId", "checklistRecordId");

ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_checklistRecordId_tenantId_fkey" FOREIGN KEY ("checklistRecordId", "tenantId") REFERENCES "ChecklistRecord"("id", "tenantId") ON DELETE CASCADE ON UPDATE NO ACTION;

-- One filed PDF a record: a re-render (the sweep's, once, after a check that
-- could not finish) removes the first before it writes the second.
CREATE UNIQUE INDEX "Attachment_one_live_generated_per_record" ON "Attachment"("tenantId", "checklistRecordId")
    WHERE "placement" = 'GENERATED' AND "deletedAt" IS NULL;

-- The PDF sweep's two halves (every 15 minutes, across workspaces, a day
-- and an hour back): completed records by their completion, and live PDFs by
-- their filing. Partial, so each holds only what the sweep can ask for.
CREATE INDEX "ChecklistRecord_pdf_sweep" ON "ChecklistRecord"("completedAt") WHERE "status" = 'COMPLETED';
CREATE INDEX "Attachment_generated_pdfs" ON "Attachment"("createdAt") WHERE "placement" = 'GENERATED' AND "deletedAt" IS NULL;

-- ─── 2) The parents' columns ──────────────────────────────────────

ALTER TABLE "Attachment" DROP CONSTRAINT "Attachment_parent_columns";
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_parent_columns" CHECK (
    ("parent" = 'WORK_ITEM' AND "workItemId" IS NOT NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL AND "checklistRecordId" IS NULL)
    OR ("parent" = 'COMMENT' AND "commentId" IS NOT NULL AND (("workItemId" IS NOT NULL) <> ("pageId" IS NOT NULL)) AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL AND "checklistRecordId" IS NULL)
    OR ("parent" = 'PAGE' AND "pageId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL AND "checklistRecordId" IS NULL)
    OR ("parent" = 'INTAKE_REQUEST' AND "intakeRequestId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "checkResultId" IS NULL AND "checklistRecordId" IS NULL)
    OR ("parent" = 'CHECK_RESULT' AND "checkResultId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL AND "checklistRecordId" IS NULL)
    OR ("parent" = 'CHECKLIST_RECORD' AND "checklistRecordId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL)
);

ALTER TABLE "FileUpload" DROP CONSTRAINT "FileUpload_parent_columns";
ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_parent_columns" CHECK (
    ("parent" = 'WORK_ITEM' AND "workItemId" IS NOT NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL AND "checklistRecordId" IS NULL)
    OR ("parent" = 'COMMENT' AND "commentId" IS NOT NULL AND (("workItemId" IS NOT NULL) <> ("pageId" IS NOT NULL)) AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL AND "checklistRecordId" IS NULL)
    -- A comment being written (4.4b, and a page's since 4.4c): its draft upload names the item or the page, and no comment yet.
    OR ("parent" = 'COMMENT' AND "commentId" IS NULL AND (("workItemId" IS NOT NULL) <> ("pageId" IS NOT NULL)) AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL AND "checklistRecordId" IS NULL)
    OR ("parent" = 'PAGE' AND "pageId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL AND "checklistRecordId" IS NULL)
    OR ("parent" = 'INTAKE_REQUEST' AND "intakeRequestId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "checkResultId" IS NULL AND "checklistRecordId" IS NULL)
    OR ("parent" = 'CHECK_RESULT' AND "checkResultId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL AND "checklistRecordId" IS NULL)
    OR ("parent" = 'CHECKLIST_RECORD' AND "checklistRecordId" IS NOT NULL AND "workItemId" IS NULL AND "commentId" IS NULL AND "pageId" IS NULL AND "intakeRequestId" IS NULL AND "checkResultId" IS NULL)
);

-- ─── 3) Placements ────────────────────────────────────────────────

ALTER TABLE "Attachment" DROP CONSTRAINT "Attachment_embedded_on_pages";
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_placement_parent" CHECK (
    ("placement" = 'LISTED' AND "parent" <> 'CHECKLIST_RECORD')
    OR ("placement" = 'EMBEDDED' AND "parent" = 'PAGE')
    OR ("placement" = 'GENERATED' AND "parent" = 'CHECKLIST_RECORD')
);

ALTER TABLE "FileUpload" DROP CONSTRAINT "FileUpload_embedded_on_pages";
ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_placement_parent" CHECK (
    ("placement" = 'LISTED' AND "parent" <> 'CHECKLIST_RECORD')
    OR ("placement" = 'EMBEDDED' AND "parent" = 'PAGE')
    OR ("placement" = 'GENERATED' AND "parent" = 'CHECKLIST_RECORD')
);

-- ─── 4) The attachment's composite identity ───────────────────────

CREATE UNIQUE INDEX "Attachment_id_tenantId_key" ON "Attachment"("id", "tenantId");

-- ─── 5) The outbox's attachment reference ─────────────────────────

ALTER TABLE "NotificationOutbox" ADD COLUMN "attachmentId" TEXT;

CREATE INDEX "NotificationOutbox_tenantId_attachmentId_idx" ON "NotificationOutbox"("tenantId", "attachmentId");

-- SET NULL on the column alone: a purged attachment leaves the row, which
-- then sends a link (the tenant id is NOT NULL and stays).
ALTER TABLE "NotificationOutbox" ADD CONSTRAINT "NotificationOutbox_attachmentId_tenantId_fkey" FOREIGN KEY ("attachmentId", "tenantId") REFERENCES "Attachment"("id", "tenantId") ON DELETE SET NULL ("attachmentId") ON UPDATE NO ACTION;

ALTER TABLE "NotificationOutbox" ADD CONSTRAINT "NotificationOutbox_attachment_type"
    CHECK ("attachmentId" IS NULL OR "type" = 'CHECKLIST_RECORD_COMPLETED');

CREATE OR REPLACE FUNCTION notification_outbox_attachment_is_record_pdf() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    IF NEW."attachmentId" IS NULL THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW."attachmentId" IS NOT DISTINCT FROM OLD."attachmentId" THEN
        RETURN NEW;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM "Attachment" a
        WHERE a."id" = NEW."attachmentId" AND a."tenantId" = NEW."tenantId"
          AND a."parent" = 'CHECKLIST_RECORD' AND a."placement" = 'GENERATED'
    ) THEN
        RAISE EXCEPTION 'OUTBOX_ATTACHMENT_NOT_RECORD_PDF: an outbox row names only a checklist record''s PDF'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER notification_outbox_attachment_is_record_pdf
    BEFORE INSERT OR UPDATE OF "attachmentId" ON "NotificationOutbox"
    FOR EACH ROW EXECUTE FUNCTION notification_outbox_attachment_is_record_pdf();

-- ─── 6) Preferences ───────────────────────────────────────────────

ALTER TABLE "NotificationPreference" DROP CONSTRAINT "NotificationPreference_immediate_types";
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_immediate_types"
    CHECK ("emailDelivery" <> 'IMMEDIATE' OR "type" IN ('WORK_ITEM_ASSIGNED', 'WORK_ITEM_WAITING_ON', 'WORK_ITEM_MENTIONED', 'WORK_ITEM_REVIEW_REQUESTED', 'WORK_ITEM_REVIEW_RETURNED', 'TIMESHEET_RETURNED', 'PAGE_MENTIONED', 'CHECKLIST_SIGN_OFF_REQUESTED', 'CHECKLIST_RECORD_COMPLETED'));

ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_no_daily_types"
    CHECK ("type" NOT IN ('CHECKLIST_RECORD_COMPLETED') OR "emailDelivery" <> 'DAILY');
