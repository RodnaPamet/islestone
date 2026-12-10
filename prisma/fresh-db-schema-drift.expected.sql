-- ════════════════════════════════════════════════════════════════════
--  EXPECTED residue of `prisma migrate diff` between a database built
--  ONLY from prisma/migrations and prisma/schema.
--
--  Produced by, and compared by:
--      npm run db:check-schema-drift            (scripts/check-fresh-db-schema-drift.mjs)
--  Run in CI by the Integration job, immediately after
--  `prisma migrate deploy`.
--
--  READ THIS BEFORE EDITING.  The gate fails on any difference in EITHER
--  direction — a statement the diff produces that is not listed here, and
--  a statement listed here that the diff no longer produces.
--
--  The residue holds THREE statements, below, each with its reason. Otherwise
--  the migrations reproduce the schema exactly. Adding a line here is the one edit that can hide a real defect, so a
--  line is added only for a divergence that is intentional, with a
--  comment group above it saying why. Widening this file is not a way to
--  make new drift pass.
-- ════════════════════════════════════════════════════════════════════

-- ==== EXPECTED RESIDUE BEGINS BELOW ====

-- ── GROUP 1 — User.emailHash: nullable in the schema, NOT NULL in the DB ──
--
-- Deliberate (sub-phase 1.5; inflect-compliance GAP-21, the same line in its
-- residue). The PII extension (src/lib/security/pii-middleware.ts) fills
-- `emailHash` from `email` on every write, so the schema's `String?` keeps
-- every `prisma.user.create` from having to name it, while the database's
-- NOT NULL refuses any row that skipped the extension. A "fix" in either
-- direction is a defect: a required schema field forces the hash into every
-- create site, a nullable column lets a row without a hash break sign-in.
-- tests/guards/pii-hash-not-null.test.ts pins both halves.
ALTER TABLE "User" ALTER COLUMN "emailHash" DROP NOT NULL;

-- ── GROUP 2 — WorkItem_tenantId_id_covering: an INCLUDE Prisma cannot declare ──
--
-- Deliberate (sub-phase 4.1g, owner decision 499; migration
-- 20270108120100_work_item_covering_index). The index is ("tenantId", "id")
-- INCLUDE ("projectId", "teamId"): an index-only path for a filter that finds
-- its items through another table and merges against the workspace's ids.
-- Prisma has no INCLUDE, reads the index as its two key columns, finds no
-- such index in the schema and would drop it. Declaring `@@index([tenantId,
-- id])` instead is no fix: the diff then pairs the declaration with the
-- partial `WorkItem_rich_text_pending` on the same two columns and renames it.
-- Nor is making the two INCLUDE columns key columns: as index conditions a
-- project's scan chose them on a restored dump and walked the whole workspace
-- once per project. tests/integration/rich-text-items.test.ts holds the
-- definition in the catalogue.
DROP INDEX "WorkItem_tenantId_id_covering";

-- ── GROUP 3 — TimeEntry_tenantId_workDate_covering: an INCLUDE Prisma cannot declare ──
--
-- Deliberate (issue #166, owner decision 547; migration
-- 20270115120000_time_entry_covering_index). The index is ("tenantId",
-- "workDate") INCLUDE ("projectId", "userId", "workItemId", "minutes",
-- "billable"): an index-only path for Time totals' window, whose quarter read
-- 158,694 buffers of heap at 100k. Prisma has no INCLUDE, reads the index as
-- its two key columns, finds no such index in the schema and would drop it.
-- Declaring `@@index([tenantId, workDate])` is no fix: the diff would then
-- recreate it without its INCLUDE columns. tests/integration/billable-rates.test.ts
-- holds the definition in the catalogue.
DROP INDEX "TimeEntry_tenantId_workDate_covering";
