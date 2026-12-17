-- Sub-phase 5.4d (owner decision 714): someone else commented on an item you
-- watch. Opt-in (off by default): the bell and the email by preference. A
-- bare ADD VALUE, alone in its migration (tests/guards/migration-enum-isolation.test.ts).
ALTER TYPE "NotificationType" ADD VALUE 'WORK_ITEM_COMMENTED';
