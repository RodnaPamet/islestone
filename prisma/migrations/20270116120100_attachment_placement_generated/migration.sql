-- Sub-phase 4.5c: the placement of a file Islestone made itself, the
-- checklist record's PDF (docs/porting/maps/4.5.md, "Attachments (4.4's
-- tables, widened)"): written only by the PDF job, never listed for removal,
-- never removable by a person. A bare ADD VALUE, alone in its migration
-- (tests/guards/migration-enum-isolation.test.ts).
ALTER TYPE "AttachmentPlacement" ADD VALUE 'GENERATED';
