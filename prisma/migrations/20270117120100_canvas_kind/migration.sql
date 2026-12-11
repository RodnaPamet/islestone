-- Sub-phase 4.6a: a canvas's kind and the workspace's "Electrical design"
-- setting (owner decisions 401 and 411; ADR 0016 §10; ADR 0006 "Electrical
-- design"; docs/porting/maps/4.6.md, "Product placement"; docs/electrical.md).
--
--   1. `Page.canvasKind`: a canvas's kind, NULL exactly on a text page (the
--      CHECK `Page_canvas_kind_on_canvas`). Every canvas that exists is a
--      whiteboard (4.2 made no other). The previous image creates a canvas
--      without naming a kind, so the BEFORE INSERT trigger
--      `page_canvas_kind_default` makes such a row a whiteboard before the
--      CHECK reads it. Chosen when the canvas is made and never changed: the
--      trigger `page_canvas_kind_immutable` refuses a change for every
--      writer, as `page_kind_immutable` refuses one of `kind` (a whiteboard's
--      stickies would be dropped by an electrical design's store path).
--   2. `TenantElectricalDesignSettings`: the setting, one row per workspace,
--      no row off; its version CHECK, row-level security and grants
--      (app_user holds no DELETE: a setting is turned off, not removed).

-- ─── 1) The canvas's kind ─────────────────────────────────────────────────

ALTER TABLE "Page" ADD COLUMN "canvasKind" "CanvasKind";

UPDATE "Page" SET "canvasKind" = 'WHITEBOARD' WHERE "kind" = 'CANVAS' AND "canvasKind" IS NULL;

CREATE FUNCTION page_canvas_kind_default() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
    IF NEW."kind" = 'CANVAS' AND NEW."canvasKind" IS NULL THEN
        NEW."canvasKind" := 'WHITEBOARD';
    END IF;
    RETURN NEW;
END;
$fn$;

CREATE TRIGGER page_canvas_kind_default
    BEFORE INSERT ON "Page"
    FOR EACH ROW EXECUTE FUNCTION page_canvas_kind_default();

ALTER TABLE "Page" ADD CONSTRAINT "Page_canvas_kind_on_canvas"
    CHECK (("kind" = 'CANVAS') = ("canvasKind" IS NOT NULL));

CREATE FUNCTION page_canvas_kind_immutable() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
    IF NEW."canvasKind" IS DISTINCT FROM OLD."canvasKind" THEN
        RAISE EXCEPTION 'PAGE_CANVAS_KIND_IMMUTABLE: canvas % is a %, and a canvas''s kind never changes', OLD."id", OLD."canvasKind";
    END IF;
    RETURN NEW;
END;
$fn$;

CREATE TRIGGER page_canvas_kind_immutable
    BEFORE UPDATE OF "canvasKind" ON "Page"
    FOR EACH ROW EXECUTE FUNCTION page_canvas_kind_immutable();

-- ─── 2) The "Electrical design" setting ──────────────────────────────────

-- CreateTable
CREATE TABLE "TenantElectricalDesignSettings" (
    "tenantId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenantElectricalDesignSettings_pkey" PRIMARY KEY ("tenantId")
);

-- AddForeignKey
ALTER TABLE "TenantElectricalDesignSettings" ADD CONSTRAINT "TenantElectricalDesignSettings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TenantElectricalDesignSettings" ADD CONSTRAINT "TenantElectricalDesignSettings_version_positive" CHECK ("version" >= 1);

GRANT SELECT, INSERT, UPDATE ON "TenantElectricalDesignSettings" TO app_user;
-- The schema's default privileges grant DELETE and TRUNCATE to app_user on
-- every new table; a setting is turned off, never removed.
REVOKE DELETE, TRUNCATE ON "TenantElectricalDesignSettings" FROM app_user;

ALTER TABLE "TenantElectricalDesignSettings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TenantElectricalDesignSettings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TenantElectricalDesignSettings"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "TenantElectricalDesignSettings"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "TenantElectricalDesignSettings"
    USING (current_setting('role') != 'app_user');
