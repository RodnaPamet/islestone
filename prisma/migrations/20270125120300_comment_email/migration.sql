-- Sub-phase 5.4d: comment by email (docs/porting/maps/5.4.md, "Comment by
-- email"; owner decisions 714 to 717). Two tenant tables, their grants,
-- row-level security and CHECKs, and the notification preference CHECKs
-- widened for the two new types (each added alone in the three migrations
-- before this one).

-- ─── 1) The enum and the tables ───────────────────────────────────

-- CreateEnum
CREATE TYPE "InboundCommentEmailStatus" AS ENUM ('PENDING', 'PROCESSED', 'DROPPED', 'FAILED');

-- CreateTable
CREATE TABLE "EmailCommentAddress" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "workItemId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "EmailCommentAddress_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InboundCommentEmail" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "addressId" TEXT,
    "userId" TEXT NOT NULL,
    "workItemId" TEXT NOT NULL,
    "svixId" TEXT NOT NULL,
    "emailId" TEXT NOT NULL,
    "status" "InboundCommentEmailStatus" NOT NULL DEFAULT 'PENDING',
    "outcomeCode" TEXT,
    "senderCheck" "IntakeSenderCheck",
    "commentId" TEXT,
    "sourceDedupeHash" TEXT,
    "attachmentsDropped" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "InboundCommentEmail_pkey" PRIMARY KEY ("id")
);

-- The token's hash is global: the webhook resolves an address before any
-- workspace is known (IntakeInboundEmail's svixId is the precedent).
CREATE UNIQUE INDEX "EmailCommentAddress_tokenHash_key" ON "EmailCommentAddress"("tokenHash");
CREATE INDEX "EmailCommentAddress_tenantId_workItemId_idx" ON "EmailCommentAddress"("tenantId", "workItemId");
CREATE INDEX "EmailCommentAddress_tenantId_expiresAt_idx" ON "EmailCommentAddress"("tenantId", "expiresAt");
CREATE UNIQUE INDEX "EmailCommentAddress_id_tenantId_key" ON "EmailCommentAddress"("id", "tenantId");
CREATE UNIQUE INDEX "EmailCommentAddress_tenantId_userId_workItemId_key" ON "EmailCommentAddress"("tenantId", "userId", "workItemId");

CREATE UNIQUE INDEX "InboundCommentEmail_svixId_key" ON "InboundCommentEmail"("svixId");
CREATE UNIQUE INDEX "InboundCommentEmail_emailId_key" ON "InboundCommentEmail"("emailId");
CREATE INDEX "InboundCommentEmail_tenantId_addressId_receivedAt_idx" ON "InboundCommentEmail"("tenantId", "addressId", "receivedAt");
CREATE INDEX "InboundCommentEmail_tenantId_receivedAt_idx" ON "InboundCommentEmail"("tenantId", "receivedAt");
CREATE INDEX "InboundCommentEmail_tenantId_userId_idx" ON "InboundCommentEmail"("tenantId", "userId");
CREATE INDEX "InboundCommentEmail_tenantId_workItemId_idx" ON "InboundCommentEmail"("tenantId", "workItemId");
CREATE UNIQUE INDEX "InboundCommentEmail_id_tenantId_key" ON "InboundCommentEmail"("id", "tenantId");
-- One message, one comment (NULLs, the rows not posted, are distinct).
CREATE UNIQUE INDEX "InboundCommentEmail_tenantId_sourceDedupeHash_key" ON "InboundCommentEmail"("tenantId", "sourceDedupeHash");

-- The sweep's read: the pending rows, oldest first. Partial, so Prisma
-- cannot declare it; the drift check does not see it.
CREATE INDEX "InboundCommentEmail_pending" ON "InboundCommentEmail"("receivedAt") WHERE "status" = 'PENDING';

ALTER TABLE "EmailCommentAddress" ADD CONSTRAINT "EmailCommentAddress_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EmailCommentAddress" ADD CONSTRAINT "EmailCommentAddress_tenantId_userId_fkey" FOREIGN KEY ("tenantId", "userId") REFERENCES "TenantMembership"("tenantId", "userId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EmailCommentAddress" ADD CONSTRAINT "EmailCommentAddress_workItemId_tenantId_fkey" FOREIGN KEY ("workItemId", "tenantId") REFERENCES "WorkItem"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InboundCommentEmail" ADD CONSTRAINT "InboundCommentEmail_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- A purged address leaves its replies naming nobody's address; only the
-- column is cleared (Prisma cannot say the column list).
ALTER TABLE "InboundCommentEmail" ADD CONSTRAINT "InboundCommentEmail_addressId_tenantId_fkey" FOREIGN KEY ("addressId", "tenantId") REFERENCES "EmailCommentAddress"("id", "tenantId") ON DELETE SET NULL ("addressId") ON UPDATE NO ACTION;
ALTER TABLE "InboundCommentEmail" ADD CONSTRAINT "InboundCommentEmail_workItemId_tenantId_fkey" FOREIGN KEY ("workItemId", "tenantId") REFERENCES "WorkItem"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── 2) Grants and row-level security ─────────────────────────────
--
-- DELETE for the purge (received replies after 30 days, expired addresses).
GRANT SELECT, INSERT, UPDATE, DELETE ON "EmailCommentAddress", "InboundCommentEmail" TO app_user;

ALTER TABLE "EmailCommentAddress" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "EmailCommentAddress" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "EmailCommentAddress"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "EmailCommentAddress"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "EmailCommentAddress"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "InboundCommentEmail" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "InboundCommentEmail" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "InboundCommentEmail"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "InboundCommentEmail"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "InboundCommentEmail"
    USING (current_setting('role') != 'app_user');

-- ─── 3) CHECKs ────────────────────────────────────────────────────

-- A token's hash is a SHA-256 in lower-case hex.
ALTER TABLE "EmailCommentAddress" ADD CONSTRAINT "EmailCommentAddress_token_hash_shape"
    CHECK ("tokenHash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "EmailCommentAddress" ADD CONSTRAINT "EmailCommentAddress_expires_after_created"
    CHECK ("expiresAt" > "createdAt");

-- A settled row names why it stopped from a closed list; a pending or posted one names nothing.
ALTER TABLE "InboundCommentEmail" ADD CONSTRAINT "InboundCommentEmail_outcome_with_status"
    CHECK (("status" IN ('DROPPED', 'FAILED')) = ("outcomeCode" IS NOT NULL));
ALTER TABLE "InboundCommentEmail" ADD CONSTRAINT "InboundCommentEmail_outcome_codes"
    CHECK ("outcomeCode" IS NULL OR "outcomeCode" IN (
        'CLOSED', 'THROTTLED', 'THROTTLED_WORKSPACE', 'ADDRESS_GONE', 'NO_CONTENT', 'AUTO_REPLY',
        'SENDER_MISMATCH', 'SENDER_UNVERIFIED', 'MEMBER_NOT_ACTIVE', 'NOT_ALLOWED', 'ITEM_UNAVAILABLE',
        'DUPLICATE', 'FETCH_FAILED', 'FETCH_NO_API_KEY', 'FETCH_NOT_FOUND', 'FETCH_UNAUTHORISED', 'FETCH_MALFORMED'));
-- A posted reply names its comment and its message; nothing else does.
ALTER TABLE "InboundCommentEmail" ADD CONSTRAINT "InboundCommentEmail_comment_when_processed"
    CHECK (("status" = 'PROCESSED') = ("commentId" IS NOT NULL AND "sourceDedupeHash" IS NOT NULL));
ALTER TABLE "InboundCommentEmail" ADD CONSTRAINT "InboundCommentEmail_settled_at"
    CHECK (("status" = 'PENDING') = ("settledAt" IS NULL));
ALTER TABLE "InboundCommentEmail" ADD CONSTRAINT "InboundCommentEmail_counts_nonnegative"
    CHECK ("attachmentsDropped" >= 0 AND "attempts" >= 0);

-- ─── 4) Notification preferences ──────────────────────────────────
--
-- `WORK_ITEM_COMMENTED` may be mailed at once (decision 714); the bell about
-- an unposted reply is never mailed (decision 715). The lists equal
-- `IMMEDIATE_EMAIL_TYPES` and `IN_APP_ONLY_TYPES` in
-- src/lib/notifications/preferences.ts.
ALTER TABLE "NotificationPreference" DROP CONSTRAINT "NotificationPreference_immediate_types";
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_immediate_types"
    CHECK ("emailDelivery" <> 'IMMEDIATE' OR "type" IN ('WORK_ITEM_ASSIGNED', 'WORK_ITEM_WAITING_ON', 'WORK_ITEM_MENTIONED', 'WORK_ITEM_REVIEW_REQUESTED', 'WORK_ITEM_REVIEW_RETURNED', 'TIMESHEET_RETURNED', 'PAGE_MENTIONED', 'CHECKLIST_SIGN_OFF_REQUESTED', 'CHECKLIST_RECORD_COMPLETED', 'AUTOMATION_NOTICE', 'WORK_ITEM_COMMENTED'));

ALTER TABLE "NotificationPreference" DROP CONSTRAINT "NotificationPreference_in_app_only_types";
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_in_app_only_types"
    CHECK ("type" NOT IN ('CALENDAR_CHANGE_NOT_APPLIED', 'TIME_OFF_CHANGED_BY_OTHER', 'FILE_QUARANTINED', 'FILE_UNCHECKED', 'AUTOMATION_RULE_HELD', 'AUTOMATION_LIMIT_REACHED', 'AUTOMATION_AUTHOR_LEFT', 'API_KEY_REVOKED', 'WEBHOOK_HELD', 'EMAIL_COMMENT_NOT_POSTED') OR "emailDelivery" = 'OFF');
