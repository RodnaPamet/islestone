-- Sub-phase 4.1c: mentions, embeds and links (docs/porting/maps/4.1.md,
-- "Person mentions (decision 354; 4.1c)" and "Notifications (decision
-- 364)"; ADR 0015 §6 and §11; owner decisions 354 and 364). A bare ADD
-- VALUE, alone in its migration (tests/guards/migration-enum-isolation.test.ts).
--
-- Someone mentioned you in a page's body. Its writer ships in the same
-- release (the collaboration server's store path); a previous image never
-- reads a row of this type it did not write, and the bell list reads the
-- type as a string.
ALTER TYPE "NotificationType" ADD VALUE 'PAGE_MENTIONED';
