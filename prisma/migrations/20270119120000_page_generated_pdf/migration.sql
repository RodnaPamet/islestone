-- Sub-phase 4.6g: an electrical design's documentation pack PDF, filed as a
-- GENERATED attachment of its canvas page (docs/porting/maps/4.6.md, "Outputs
-- (decision 408)", the plan's item 7 and "Rules no decision names (4.6g, as
-- built)"; owner decisions 408 and 417; ADR 0017).
--
-- 4.5c made `GENERATED` the placement of a file Islestone made itself and
-- allowed it on a checklist record alone. Here:
--
--   1. the two placement CHECKs, replaced: GENERATED is allowed on a PAGE too
--      (the canvas page the PDF is made from). Every other clause is
--      unchanged: EMBEDDED only on a page, LISTED never on a checklist
--      record, and a checklist record's file always GENERATED;
--   2. at most one live GENERATED attachment a page (a partial unique, as a
--      record's): making the PDF again removes the previous one in the
--      filing transaction before it binds the new one;
--   3. what a page's PDF drew of its underlays (owner decision 593): the
--      attachment ids it drew and those it could not draw yet, a JSON object
--      on that PDF's row alone, read by its stale note.
--
-- Compatible with the previous image: it writes no page PDF, and its rows
-- satisfy the widened CHECKs. Forward only.

-- ─── 1) Placements ────────────────────────────────────────────────

ALTER TABLE "Attachment" DROP CONSTRAINT "Attachment_placement_parent";
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_placement_parent" CHECK (
    ("placement" = 'LISTED' AND "parent" <> 'CHECKLIST_RECORD')
    OR ("placement" = 'EMBEDDED' AND "parent" = 'PAGE')
    OR ("placement" = 'GENERATED' AND "parent" IN ('CHECKLIST_RECORD', 'PAGE'))
);

ALTER TABLE "FileUpload" DROP CONSTRAINT "FileUpload_placement_parent";
ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_placement_parent" CHECK (
    ("placement" = 'LISTED' AND "parent" <> 'CHECKLIST_RECORD')
    OR ("placement" = 'EMBEDDED' AND "parent" = 'PAGE')
    OR ("placement" = 'GENERATED' AND "parent" IN ('CHECKLIST_RECORD', 'PAGE'))
);

-- ─── 2) One live PDF a page ───────────────────────────────────────

CREATE UNIQUE INDEX "Attachment_one_live_generated_per_page" ON "Attachment"("tenantId", "pageId")
    WHERE "placement" = 'GENERATED' AND "parent" = 'PAGE' AND "deletedAt" IS NULL;

-- ─── 3) The underlays a page's PDF drew ──────────────────────────

ALTER TABLE "Attachment" ADD COLUMN "packUnderlaysJson" JSONB;
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_pack_underlays_page_pdf" CHECK (
    "packUnderlaysJson" IS NULL
    OR ("placement" = 'GENERATED' AND "parent" = 'PAGE' AND jsonb_typeof("packUnderlaysJson") = 'object')
);
