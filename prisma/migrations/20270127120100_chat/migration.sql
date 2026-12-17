-- Sub-phase 5.4a: Slack (docs/porting/maps/5.4.md, "The model"; ADR 0022;
-- owner decisions 698 to 709). Two tenant tables, their grants, row-level
-- security and CHECKs, and the notification preference CHECK widened for
-- `CHAT_CONNECTION_STOPPED` (added alone in the migration before this one).
-- Chat channels (`ChatChannel`) are 5.4b's; Microsoft Teams is not modelled
-- (decision 702).

-- ─── 1) The enums and the tables ──────────────────────────────────

-- CreateEnum
CREATE TYPE "ChatProvider" AS ENUM ('SLACK');

-- CreateEnum
CREATE TYPE "ChatConnectionState" AS ENUM ('CONNECTED', 'REMOVED_AT_PROVIDER', 'DISCONNECTING');

-- CreateEnum
CREATE TYPE "ChatConnectionStopReason" AS ENUM ('UNINSTALLED_AT_PROVIDER', 'TOKEN_REFUSED');

-- CreateTable
CREATE TABLE "ChatConnection" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "provider" "ChatProvider" NOT NULL,
    "providerWorkspaceId" TEXT NOT NULL,
    "nameEncrypted" TEXT NOT NULL,
    "tokenEncrypted" TEXT,
    "grantedScopes" TEXT[],
    "state" "ChatConnectionState" NOT NULL DEFAULT 'CONNECTED',
    "stopReason" "ChatConnectionStopReason",
    "connectedByUserId" TEXT NOT NULL,
    "lastReceivedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChatConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChatIdentity" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "providerUserId" TEXT NOT NULL,
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastActedAt" TIMESTAMP(3),

    CONSTRAINT "ChatIdentity_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ChatConnection_tenantId_state_idx" ON "ChatConnection"("tenantId", "state");
-- One Slack team, one workspace (the map's rule 3): the index spans
-- workspaces, as IntakeInboundEmail's svixId does. The receivers resolve a
-- connection by it before any workspace is known (under webhook-ingest).
CREATE UNIQUE INDEX "ChatConnection_provider_providerWorkspaceId_key" ON "ChatConnection"("provider", "providerWorkspaceId");
CREATE UNIQUE INDEX "ChatConnection_id_tenantId_key" ON "ChatConnection"("id", "tenantId");

CREATE INDEX "ChatIdentity_tenantId_userId_idx" ON "ChatIdentity"("tenantId", "userId");
CREATE INDEX "ChatIdentity_tenantId_connectionId_linkedAt_idx" ON "ChatIdentity"("tenantId", "connectionId", "linkedAt");
-- One member per Slack user of a connection, one link per member and connection.
CREATE UNIQUE INDEX "ChatIdentity_connectionId_providerUserId_key" ON "ChatIdentity"("connectionId", "providerUserId");
CREATE UNIQUE INDEX "ChatIdentity_connectionId_userId_key" ON "ChatIdentity"("connectionId", "userId");

ALTER TABLE "ChatConnection" ADD CONSTRAINT "ChatConnection_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ChatIdentity" ADD CONSTRAINT "ChatIdentity_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- A link goes with its connection and with its membership (decision 705).
ALTER TABLE "ChatIdentity" ADD CONSTRAINT "ChatIdentity_connectionId_tenantId_fkey" FOREIGN KEY ("connectionId", "tenantId") REFERENCES "ChatConnection"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ChatIdentity" ADD CONSTRAINT "ChatIdentity_tenantId_userId_fkey" FOREIGN KEY ("tenantId", "userId") REFERENCES "TenantMembership"("tenantId", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── 2) Grants and row-level security ─────────────────────────────
--
-- DELETE for the teardown (a connection after its links) and an unlink.
GRANT SELECT, INSERT, UPDATE, DELETE ON "ChatConnection", "ChatIdentity" TO app_user;

ALTER TABLE "ChatConnection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChatConnection" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ChatConnection"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ChatConnection"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ChatConnection"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "ChatIdentity" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChatIdentity" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ChatIdentity"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ChatIdentity"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ChatIdentity"
    USING (current_setting('role') != 'app_user');

-- ─── 3) CHECKs ────────────────────────────────────────────────────

-- Slack's identifiers, in the shapes Slack issues them.
ALTER TABLE "ChatConnection" ADD CONSTRAINT "ChatConnection_provider_workspace_shape"
    CHECK ("providerWorkspaceId" ~ '^T[A-Z0-9]{2,30}$');
ALTER TABLE "ChatIdentity" ADD CONSTRAINT "ChatIdentity_provider_user_shape"
    CHECK ("providerUserId" ~ '^[UW][A-Z0-9]{2,30}$');
-- The token and the name are only ever stored encrypted (the manifest's envelope).
ALTER TABLE "ChatConnection" ADD CONSTRAINT "ChatConnection_ciphertext_shape"
    CHECK ("nameEncrypted" ~ '^v[12]:' AND ("tokenEncrypted" IS NULL OR "tokenEncrypted" ~ '^v[12]:'));
-- A connected connection holds its token; one Slack stopped holds none (the
-- map's rule 4: destroyed on uninstall or revocation). A disconnecting one
-- keeps it only until the teardown has called `apps.uninstall` with it
-- (rule 25: Islestone is removed from Slack first, then the credential).
ALTER TABLE "ChatConnection" ADD CONSTRAINT "ChatConnection_token_while_connected"
    CHECK (("state" = 'CONNECTED' AND "tokenEncrypted" IS NOT NULL)
        OR ("state" = 'REMOVED_AT_PROVIDER' AND "tokenEncrypted" IS NULL)
        OR "state" = 'DISCONNECTING');
-- A stop names its reason; nothing else does.
ALTER TABLE "ChatConnection" ADD CONSTRAINT "ChatConnection_stop_reason_with_state"
    CHECK (("state" = 'REMOVED_AT_PROVIDER') = ("stopReason" IS NOT NULL));
ALTER TABLE "ChatConnection" ADD CONSTRAINT "ChatConnection_scopes_bounded"
    CHECK (cardinality("grantedScopes") <= 50);

-- ─── 4) Notification preferences ──────────────────────────────────
--
-- A stopped chat connection is never mailed. The list equals
-- `IN_APP_ONLY_TYPES` in src/lib/notifications/preferences.ts.
ALTER TABLE "NotificationPreference" DROP CONSTRAINT "NotificationPreference_in_app_only_types";
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_in_app_only_types"
    CHECK ("type" NOT IN ('CALENDAR_CHANGE_NOT_APPLIED', 'TIME_OFF_CHANGED_BY_OTHER', 'FILE_QUARANTINED', 'FILE_UNCHECKED', 'AUTOMATION_RULE_HELD', 'AUTOMATION_LIMIT_REACHED', 'AUTOMATION_AUTHOR_LEFT', 'API_KEY_REVOKED', 'WEBHOOK_HELD', 'EMAIL_COMMENT_NOT_POSTED', 'IMPORT_COMPLETED', 'IMPORT_FAILED', 'CHAT_CONNECTION_STOPPED') OR "emailDelivery" = 'OFF');
