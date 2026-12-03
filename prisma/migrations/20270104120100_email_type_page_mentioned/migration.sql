-- Sub-phase 4.1c: mentions, embeds and links (docs/porting/maps/4.1.md,
-- "Notifications (decision 364)"; ADR 0015 §11; owner decision 364). A bare
-- ADD VALUE, alone in its migration (tests/guards/migration-enum-isolation.test.ts).
--
-- Someone mentioned you in a page's body, mailed at once when your
-- preference says so (the default); never the page's text (decision 130).
-- While Watchtower rolls the images, a worker still on the previous image
-- cannot read an outbox row of this type: its drain fails that tick and the
-- next tick on the new image sends the row (each row is claimed before its send).
ALTER TYPE "EmailNotificationType" ADD VALUE 'PAGE_MENTIONED';
