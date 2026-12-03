-- Sub-phase 4.2a: a page's kind (owner decision 376; ADR 0016 §1;
-- docs/porting/maps/4.2.md, "The model (4.2a)").
--
--   1. `Page.kind`, TEXT for every page that exists (the default), chosen
--      when a page is made and never changed: the trigger
--      `page_kind_immutable` refuses a change for every writer, since a
--      text page's contents would not parse as a canvas, nor a canvas's as
--      text. A CHECK cannot compare the old row with the new.
--   2. The `CANVAS` link type is retired (decision 376; ADR 0002 §19): a
--      canvas is linked as a `PAGE`. `addWorkItemLink` refused `CANVAS`
--      from 2.2 on, so no stored row can hold it; this migration refuses to
--      run if one does rather than rewrite it.
--
-- The previous image selects no `kind` and writes none, so every page it
-- creates is TEXT, which is what it is.

-- 1) The column.
ALTER TABLE "Page" ADD COLUMN "kind" "PageKind" NOT NULL DEFAULT 'TEXT';

CREATE FUNCTION page_kind_immutable() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
    IF NEW."kind" IS DISTINCT FROM OLD."kind" THEN
        RAISE EXCEPTION 'PAGE_KIND_IMMUTABLE: page % is a %, and a page''s kind never changes', OLD."id", OLD."kind";
    END IF;
    RETURN NEW;
END;
$fn$;

CREATE TRIGGER page_kind_immutable
    BEFORE UPDATE OF "kind" ON "Page"
    FOR EACH ROW EXECUTE FUNCTION page_kind_immutable();

-- 2) No stored link is a CANVAS link (checked, never rewritten).
DO $chk$
BEGIN
    IF EXISTS (SELECT 1 FROM "WorkItemLink" WHERE "type" = 'CANVAS') THEN
        RAISE EXCEPTION 'CANVAS_LINK_STORED: a WorkItemLink of type CANVAS exists; a canvas is linked as a PAGE (decision 376)';
    END IF;
END;
$chk$;
