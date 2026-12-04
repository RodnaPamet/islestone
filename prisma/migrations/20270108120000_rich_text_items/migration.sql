-- Sub-phase 4.1g: rich text in work items (docs/porting/maps/4.1.md, "Rich
-- text in work items (4.1g; decision 340)"; ADR 0015 §8; ADR 0002 §11; owner
-- decisions 340 and 368 to 374; docs/work-items.md, "Rich text (4.1g)").
--
-- A work item's description, an item comment's body and an item template's
-- description become item-text documents (canonical ProseMirror JSON of the
-- item-text node set, validated by `sanitizeRichTextDocument`). The document
-- goes in a new column beside the old one, which becomes its plain-text
-- projection (decision 369): `WorkItem.descriptionJson` and
-- `WorkItemTemplate.descriptionJson` are added here; `Comment.bodyJson`
-- exists since 4.1d (page comments). All three are ENCRYPTED by the manifest
-- (`src/lib/security/encrypted-fields.ts`), so Postgres cannot read or
-- convert them: the `rich-text-conversion` job converts what exists through
-- the decrypting client, never this migration.
--
--   1. The two columns (nullable: a row not yet converted has none).
--   2. Two partial indexes the conversion job walks, tenant-leading: the
--      rows that hold text and no document. Converted rows leave them, so a
--      converted workspace's walk reads nothing (each page reads only its own
--      rows, issue #79's rule). Item templates are few per project and are
--      walked by the tenant index.
--
-- Additive: the previous image reads and writes only the text columns, and a
-- row it writes during the roll is read through its text again (the new
-- image's stale-document check, `itemTextFromStored`).

-- ─── 1) The columns ─────────────────────────────────────────────────

-- AlterTable
ALTER TABLE "WorkItem" ADD COLUMN "descriptionJson" TEXT;

-- AlterTable
ALTER TABLE "WorkItemTemplate" ADD COLUMN "descriptionJson" TEXT;

-- ─── 2) What the conversion walks ───────────────────────────────────

CREATE INDEX "WorkItem_rich_text_pending" ON "WorkItem" ("tenantId", "id")
    WHERE "descriptionJson" IS NULL AND "description" IS NOT NULL;

-- Item comments only: a page comment holds its document from its first row
-- (the CHECK `Comment_page_rich_text`, 4.1d).
CREATE INDEX "Comment_rich_text_pending" ON "Comment" ("tenantId", "id")
    WHERE "bodyJson" IS NULL AND "workItemId" IS NOT NULL;
