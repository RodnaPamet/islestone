-- Sub-phase 4.1e: how a page version was made (owner decision 349; ADR 0015
-- §4; docs/porting/maps/4.1.md, "Versions (decisions 348 to 350; 4.1e)").
-- The enum is created in a migration of its own, before the table that uses
-- it (the next migration), so each lands on its own boundary
-- (tests/guards/migration-enum-isolation.test.ts).

-- CreateEnum
CREATE TYPE "PageVersionOrigin" AS ENUM ('AUTOMATIC', 'SAVED', 'BEFORE_RESTORE');
