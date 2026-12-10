-- Sub-phase 4.4b: uploads and attachments on items and comments
-- (docs/porting/maps/4.4.md, "Notifications and live updates"; ADR 0017;
-- owner decision 463). A bare ADD VALUE, alone in its migration
-- (tests/guards/migration-enum-isolation.test.ts).
--
-- A file you attached could not be checked for malware and is held; to the
-- workspace's Owners when the uploader has left. Bell only, as
-- FILE_QUARANTINED.
ALTER TYPE "NotificationType" ADD VALUE 'FILE_UNCHECKED';
