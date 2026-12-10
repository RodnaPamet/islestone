-- Sub-phase 4.5b: evidence on a check result (docs/porting/maps/4.5.md,
-- "Attachments (4.4's tables, widened)"; ADR 0017; ADR 0018). A bare ADD
-- VALUE, alone in its migration (tests/guards/migration-enum-isolation.test.ts).
--
-- The value is first used two migrations on, by the widened parent CHECKs
-- and the trigger of `20270114120400_check_result_attachments`. A previous
-- image never reads an attachment of this parent it did not write: its item
-- and comment reads name their own parents.
ALTER TYPE "AttachmentParent" ADD VALUE 'CHECK_RESULT';
