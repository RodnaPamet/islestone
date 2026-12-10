-- Sub-phase 4.5b: the immediate email of a sign-off request
-- (docs/porting/maps/4.5.md, "Notifications and sending the PDF"; ADR 0018).
-- A bare ADD VALUE, alone in its migration
-- (tests/guards/migration-enum-isolation.test.ts).
--
-- Its writer ships in the same release. While Watchtower rolls the images, a
-- worker still on the previous image cannot read an outbox row of this type:
-- its drain fails that tick and the next tick on the new image sends the row
-- (each row is claimed before its send).
ALTER TYPE "EmailNotificationType" ADD VALUE 'CHECKLIST_SIGN_OFF_REQUESTED';
