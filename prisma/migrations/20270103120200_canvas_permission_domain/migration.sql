-- Sub-phase 4.2a: the unused `canvas` permission domain is removed (owner
-- decision 377; ADR 0016 §1; docs/porting/maps/4.2.md, "Keys"). A canvas is
-- a page and follows the page's `pages.*` keys; nothing ever read
-- `canvas.view` or `canvas.edit`.
--
-- Stored custom roles lose their `canvas` object, whatever it held. Audited
-- by count: one `CUSTOM_ROLES_CANVAS_GRANTS_DROPPED` entry per workspace that
-- had roles rewritten, written to the audit outbox here and appended to the
-- hash chain by the `audit-outbox-flush` drain within five minutes (the
-- chain's hash is computed by the application, which a migration cannot
-- run; decision 339's pattern). The entry names the count, never a role's
-- grants. Idempotent: a role with no `canvas` key is left alone, so a second
-- run changes nothing and queues nothing.
--
-- The previous image reads a role without `canvas` and falls back to the
-- base role's defaults for that domain (`parsePermissionsJson`); no route
-- asks a `canvas` key, so nothing it serves changes.

WITH rewritten AS (
    UPDATE "TenantCustomRole" r
       SET "grantsJson" = r."grantsJson" - 'canvas',
           "updatedAt" = CURRENT_TIMESTAMP
     WHERE jsonb_typeof(r."grantsJson") = 'object'
       AND r."grantsJson" ? 'canvas'
    RETURNING r."tenantId"
),
per_workspace AS (
    SELECT "tenantId", count(*)::integer AS "roles" FROM rewritten GROUP BY "tenantId"
)
INSERT INTO "AuditOutbox" ("id", "tenantId", "payloadJson", "occurredAt", "action", "status", "attempts", "nextAttemptAt", "createdAt")
SELECT gen_random_uuid()::text,
       w."tenantId",
       jsonb_build_object(
           'tenantId', w."tenantId",
           'userId', NULL,
           'actorType', 'SYSTEM',
           'entity', 'TenantCustomRole',
           'entityId', w."tenantId",
           'action', 'CUSTOM_ROLES_CANVAS_GRANTS_DROPPED',
           'details', format('Dropped the canvas grants of %s custom role(s); a canvas follows the pages keys (decision 377)', w."roles"),
           'detailsJson', jsonb_build_object(
               'category', 'custom',
               'operation', 'permission_domain_removed',
               'domain', 'canvas',
               'rolesRewritten', w."roles",
               'decision', 377
           )
       ),
       CURRENT_TIMESTAMP,
       'CUSTOM_ROLES_CANVAS_GRANTS_DROPPED',
       'PENDING',
       0,
       CURRENT_TIMESTAMP,
       CURRENT_TIMESTAMP
  FROM per_workspace w;
