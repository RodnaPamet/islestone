-- Sub-phase 4.6a: what a canvas holds (owner decision 401; ADR 0016 §10; ADR
-- 0006 "Canvas kind"; docs/porting/maps/4.6.md, "Product placement"). A
-- whiteboard holds the generic shapes, an electrical design the electrical
-- symbols with text, frames and work item shapes. The enum is created in a
-- migration of its own, before the column that uses it (the next migration),
-- so each lands on its own boundary (tests/guards/migration-enum-isolation.test.ts).

-- CreateEnum
CREATE TYPE "CanvasKind" AS ENUM ('WHITEBOARD', 'ELECTRICAL_DESIGN');
