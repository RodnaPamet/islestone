-- Sub-phase 5.1a: an automation rule's Notify action (owner decision 624;
-- docs/porting/maps/5.1.md, "Actions"). A bare ADD VALUE, alone in its
-- migration (tests/guards/migration-enum-isolation.test.ts).
--
-- The bell carries the rule's own words (sanitised, at most 280 characters)
-- and names the item it is about; never an item's description or a
-- comment's text (decision 130). Its writer ships in the same release.
ALTER TYPE "NotificationType" ADD VALUE 'AUTOMATION_NOTICE';
