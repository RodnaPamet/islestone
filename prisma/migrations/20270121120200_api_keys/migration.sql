-- Sub-phase 5.2a: API keys (docs/porting/maps/5.2.md, "API keys" and "The
-- model"; ADR 0020; owner decisions 641 to 651).
--
-- 1) `TenantApiKey`: a secret a program presents to `/api/v1/`, acting for the
--    member who made it (decision 645), narrowed by its scopes (decision 647)
--    and, when `limitedToProjects`, by its projects (decision 648). Stored as
--    the hex SHA-256 of the whole key (unique), a 12-character display prefix
--    beside it; the plaintext is shown once. No expiry, or one at most 366
--    days after creation (decision 649: the form's 365 days with a margin for
--    the time of day). Revoked, never deleted: `app_user` holds no DELETE.
--    `userId` is a key to `User` RESTRICT and NOT to the membership, so a
--    removed member's revoked key stays for the audit trail.
-- 2) `TenantApiKeyProject`: the projects a key is limited to; it goes with
--    its key's or its project's cascade (a purged project leaves the key
--    with one project fewer), never on its own.
--
-- Both are tenant tables: tenant-leading indexes, the four row-level-security
-- policies with FORCE, and their own grants. The previous image never reads
-- either table.

-- ─── 1) Prisma's DDL ─────────────────────────────────────────────
CREATE TYPE "ApiKeyRevokedReason" AS ENUM ('BY_PERSON', 'BY_ADMIN', 'MEMBER_REMOVED', 'REPLACED');

CREATE TABLE "TenantApiKey" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "keyPrefix" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "scopes" TEXT[],
    "limitedToProjects" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokedByUserId" TEXT,
    "revokedReason" "ApiKeyRevokedReason",
    "lastUsedAt" TIMESTAMP(3),
    "replacesKeyId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenantApiKey_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "TenantApiKeyProject" (
    "tenantId" TEXT NOT NULL,
    "apiKeyId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,

    CONSTRAINT "TenantApiKeyProject_pkey" PRIMARY KEY ("apiKeyId","projectId")
);

CREATE UNIQUE INDEX "TenantApiKey_keyHash_key" ON "TenantApiKey"("keyHash");
CREATE INDEX "TenantApiKey_tenantId_userId_createdAt_idx" ON "TenantApiKey"("tenantId", "userId", "createdAt");
CREATE INDEX "TenantApiKey_tenantId_createdAt_idx" ON "TenantApiKey"("tenantId", "createdAt");
CREATE UNIQUE INDEX "TenantApiKey_id_tenantId_key" ON "TenantApiKey"("id", "tenantId");
CREATE INDEX "TenantApiKeyProject_tenantId_projectId_idx" ON "TenantApiKeyProject"("tenantId", "projectId");

ALTER TABLE "TenantApiKey" ADD CONSTRAINT "TenantApiKey_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TenantApiKey" ADD CONSTRAINT "TenantApiKey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TenantApiKeyProject" ADD CONSTRAINT "TenantApiKeyProject_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TenantApiKeyProject" ADD CONSTRAINT "TenantApiKeyProject_apiKeyId_tenantId_fkey" FOREIGN KEY ("apiKeyId", "tenantId") REFERENCES "TenantApiKey"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TenantApiKeyProject" ADD CONSTRAINT "TenantApiKeyProject_projectId_tenantId_fkey" FOREIGN KEY ("projectId", "tenantId") REFERENCES "Project"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── 2) What Prisma cannot declare ────────────────────────────────

-- A name of 1 to 100 characters; the key's hash is 64 hex characters and its
-- display prefix is `islk_` and 7 more; scopes are present.
ALTER TABLE "TenantApiKey" ADD CONSTRAINT "TenantApiKey_name_length"
    CHECK (char_length("name") BETWEEN 1 AND 100);
ALTER TABLE "TenantApiKey" ADD CONSTRAINT "TenantApiKey_key_shape"
    CHECK ("keyHash" ~ '^[0-9a-f]{64}$' AND "keyPrefix" ~ '^islk_[A-Za-z0-9_-]{7}$');
ALTER TABLE "TenantApiKey" ADD CONSTRAINT "TenantApiKey_scopes_present"
    CHECK ("scopes" IS NOT NULL AND cardinality("scopes") BETWEEN 1 AND 20);

-- Decision 649: no expiry (NULL), or one after creation and at most 366 days
-- later. "Replace key" sets the replaced key to expire 24 hours after the
-- replacement, whatever its age, in the write that stamps `updatedAt`: that
-- is the one later date the window admits (`updatedAt` + 25 hours), so an old
-- key with no expiry can still be replaced with its 24 hours of overlap.
ALTER TABLE "TenantApiKey" ADD CONSTRAINT "TenantApiKey_expiry_window"
    CHECK ("expiresAt" IS NULL OR ("expiresAt" > "createdAt"
        AND "expiresAt" <= GREATEST("createdAt" + INTERVAL '366 days', "updatedAt" + INTERVAL '25 hours')));

-- The revocation's time, who and why: all three or none.
ALTER TABLE "TenantApiKey" ADD CONSTRAINT "TenantApiKey_revocation_whole"
    CHECK (("revokedAt" IS NULL) = ("revokedByUserId" IS NULL) AND ("revokedAt" IS NULL) = ("revokedReason" IS NULL));

-- The expiry reminder (`api-key-expiry`) reads only keys that have an expiry
-- and are not revoked; a key with none is never read (decision 649).
CREATE INDEX "TenantApiKey_expiring" ON "TenantApiKey"("expiresAt")
    WHERE "expiresAt" IS NOT NULL AND "revokedAt" IS NULL;

-- ─── 3) Grants and row-level security ─────────────────────────────
-- No DELETE on either: a key is revoked, never deleted, and its projects go
-- only with a cascade, which runs as the table owner.
GRANT SELECT, INSERT, UPDATE ON "TenantApiKey" TO app_user;
GRANT SELECT, INSERT, UPDATE ON "TenantApiKeyProject" TO app_user;
-- The schema's default privileges grant DELETE on every new table; take it back.
REVOKE DELETE, TRUNCATE ON "TenantApiKey", "TenantApiKeyProject" FROM app_user;

ALTER TABLE "TenantApiKey" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TenantApiKey" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TenantApiKey"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "TenantApiKey"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "TenantApiKey"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "TenantApiKeyProject" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TenantApiKeyProject" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TenantApiKeyProject"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "TenantApiKeyProject"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "TenantApiKeyProject"
    USING (current_setting('role') != 'app_user');

-- A revoked key's bell is in-app only (the map's "Keys": API_KEY_REVOKED,
-- bell); API_KEY_EXPIRING takes email by preference, daily by default.
ALTER TABLE "NotificationPreference" DROP CONSTRAINT "NotificationPreference_in_app_only_types";
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_in_app_only_types"
    CHECK ("type" NOT IN ('CALENDAR_CHANGE_NOT_APPLIED', 'TIME_OFF_CHANGED_BY_OTHER', 'FILE_QUARANTINED', 'FILE_UNCHECKED', 'AUTOMATION_RULE_HELD', 'AUTOMATION_LIMIT_REACHED', 'AUTOMATION_AUTHOR_LEFT', 'API_KEY_REVOKED') OR "emailDelivery" = 'OFF');
