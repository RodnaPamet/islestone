-- Sub-phase 5.4b: chat channels (docs/porting/maps/5.4.md, "Channel posts"
-- and "The model"; ADR 0022; owner decisions 710 to 712). One tenant table,
-- its grants, row-level security and CHECKs, and the notification
-- preference CHECK widened for `CHAT_CHANNEL_REMOVED` (added alone in the
-- migration before this one). Nothing Islestone posts is stored.

-- ─── 1) The enums and the table ───────────────────────────────────

-- CreateEnum
CREATE TYPE "ChatChannelStatus" AS ENUM ('ENABLED', 'REMOVED');

-- CreateEnum
CREATE TYPE "ChatChannelRemovalReason" AS ENUM ('NOT_IN_CHANNEL', 'CHANNEL_NOT_FOUND', 'ARCHIVED');

-- CreateTable
CREATE TABLE "ChatChannel" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "providerChannelId" TEXT NOT NULL,
    "nameEncrypted" TEXT NOT NULL,
    "sharedOutside" BOOLEAN NOT NULL DEFAULT false,
    "status" "ChatChannelStatus" NOT NULL DEFAULT 'ENABLED',
    "removalReason" "ChatChannelRemovalReason",
    "addedByUserId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChatChannel_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ChatChannel_tenantId_createdAt_idx" ON "ChatChannel"("tenantId", "createdAt");
-- One row a Slack channel and connection: adding it again re-enables the row.
CREATE UNIQUE INDEX "ChatChannel_connectionId_providerChannelId_key" ON "ChatChannel"("connectionId", "providerChannelId");

ALTER TABLE "ChatChannel" ADD CONSTRAINT "ChatChannel_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- A channel goes with its connection (the teardown, rule 25).
ALTER TABLE "ChatChannel" ADD CONSTRAINT "ChatChannel_connectionId_tenantId_fkey" FOREIGN KEY ("connectionId", "tenantId") REFERENCES "ChatConnection"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── 2) Grants and row-level security ─────────────────────────────
--
-- DELETE for a person's "Remove" and the teardown.
GRANT SELECT, INSERT, UPDATE, DELETE ON "ChatChannel" TO app_user;

ALTER TABLE "ChatChannel" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChatChannel" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ChatChannel"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ChatChannel"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ChatChannel"
    USING (current_setting('role') != 'app_user');

-- ─── 3) CHECKs ────────────────────────────────────────────────────

-- Slack's public (`C…`) and private (`G…`) channel ids; never a direct
-- message (`D…`), which is not a channel.
ALTER TABLE "ChatChannel" ADD CONSTRAINT "ChatChannel_provider_channel_shape"
    CHECK ("providerChannelId" ~ '^[CG][A-Z0-9]{2,30}$');
-- The name is only ever stored encrypted (the manifest's envelope).
ALTER TABLE "ChatChannel" ADD CONSTRAINT "ChatChannel_ciphertext_shape"
    CHECK ("nameEncrypted" ~ '^v[12]:');
-- A removal names its reason; nothing else does.
ALTER TABLE "ChatChannel" ADD CONSTRAINT "ChatChannel_removal_reason_with_status"
    CHECK (("status" = 'REMOVED') = ("removalReason" IS NOT NULL));

-- ─── 4) Notification preferences ──────────────────────────────────
--
-- A removed chat channel is never mailed. The list equals
-- `IN_APP_ONLY_TYPES` in src/lib/notifications/preferences.ts: 5.4a's list
-- (migration 20270127120100_chat) and `CHAT_CHANNEL_REMOVED`.
ALTER TABLE "NotificationPreference" DROP CONSTRAINT "NotificationPreference_in_app_only_types";
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_in_app_only_types"
    CHECK ("type" NOT IN ('CALENDAR_CHANGE_NOT_APPLIED', 'TIME_OFF_CHANGED_BY_OTHER', 'FILE_QUARANTINED', 'FILE_UNCHECKED', 'AUTOMATION_RULE_HELD', 'AUTOMATION_LIMIT_REACHED', 'AUTOMATION_AUTHOR_LEFT', 'API_KEY_REVOKED', 'WEBHOOK_HELD', 'EMAIL_COMMENT_NOT_POSTED', 'IMPORT_COMPLETED', 'IMPORT_FAILED', 'CHAT_CONNECTION_STOPPED', 'CHAT_CHANNEL_REMOVED') OR "emailDelivery" = 'OFF');
