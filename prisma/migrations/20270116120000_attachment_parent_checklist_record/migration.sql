-- Sub-phase 4.5c: a completed checklist record's PDF is an attachment of the
-- record (docs/porting/maps/4.5.md, "Attachments (4.4's tables, widened)" and
-- "The PDF"; ADR 0017; ADR 0018). A bare ADD VALUE, alone in its migration
-- (tests/guards/migration-enum-isolation.test.ts).
--
-- The value is first used by the widened parent CHECKs of
-- `20270116120400_checklist_record_pdf`. A previous image never reads an
-- attachment of this parent it did not write: its reads name their own
-- parents.
ALTER TYPE "AttachmentParent" ADD VALUE 'CHECKLIST_RECORD';
