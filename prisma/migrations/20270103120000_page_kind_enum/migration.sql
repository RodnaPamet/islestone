-- Sub-phase 4.2a: what a page's body is (owner decision 376; ADR 0016 §1;
-- docs/porting/maps/4.2.md, "The model (4.2a)"). A canvas is a kind of page in
-- 4.1a's tree, not a table of its own. The enum is created in a migration of
-- its own, before the column that uses it (the next migration), so each lands
-- on its own boundary (tests/guards/migration-enum-isolation.test.ts).

-- CreateEnum
CREATE TYPE "PageKind" AS ENUM ('TEXT', 'CANVAS');
