-- Sub-phase 5.2c: webhooks and the delivery log (docs/porting/maps/5.2.md,
-- "Webhooks" and "The model"; ADR 0020; owner decisions 653 to 658).
--
-- 1) `Webhook`: a URL that receives signed deliveries for chosen events, the
--    workspace's (`projectId` NULL) or one project's, cascading with the
--    project (decision 653). The URL and the signing secrets are encrypted
--    (the field manifest; CHECKed to a ciphertext shape); the host is
--    plaintext for display. Deleted softly: `app_user` holds no DELETE, and
--    its log stays to the window.
-- 2) `WebhookDelivery`: one event sent to one webhook (decisions 656 to 658).
--    Its `idempotencyKey` is the `webhook-id` header, unique per webhook among
--    first sends (a partial unique: "Send again" repeats the id); the payload
--    is encrypted (it holds an item's title, status name and project key,
--    decision 654). `app_user` holds DELETE for the 30-day purge (decision
--    657), which runs as each workspace's system user.
-- 3) `WebhookDeliveryAttempt`: one attempt's time, status and failure code,
--    never a response body or header; it goes with its delivery.
--
-- Each is a tenant table: tenant-leading indexes, the four row-level-security
-- policies with FORCE, and its own grants. The previous image never reads
-- them.

-- ─── 1) Prisma's DDL ─────────────────────────────────────────────
CREATE TYPE "WebhookStatus" AS ENUM ('ENABLED', 'DISABLED');
CREATE TYPE "WebhookHold" AS ENUM ('REPEATED_FAILURES', 'PROJECT_ARCHIVED', 'URL_REFUSED');
CREATE TYPE "WebhookDeliveryCause" AS ENUM ('EVENT', 'AUTOMATION', 'TEST', 'SENT_AGAIN');
CREATE TYPE "WebhookDeliveryStatus" AS ENUM ('PENDING', 'SENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED');
CREATE TYPE "WebhookDeliveryFailure" AS ENUM ('URL_REFUSED', 'REDIRECT_REFUSED', 'TIMED_OUT', 'CONNECTION_FAILED', 'HTTP_STATUS', 'ATTEMPTS_EXHAUSTED', 'WEBHOOK_OFF', 'WEBHOOK_HELD', 'WEBHOOK_DELETED');

CREATE TABLE "Webhook" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "projectId" TEXT,
    "name" TEXT NOT NULL,
    "urlEncrypted" TEXT NOT NULL,
    "urlHost" TEXT NOT NULL,
    "signingSecretEncrypted" TEXT NOT NULL,
    "previousSigningSecretEncrypted" TEXT,
    "previousSigningSecretEndsAt" TIMESTAMP(3),
    "eventNames" TEXT[],
    "status" "WebhookStatus" NOT NULL DEFAULT 'ENABLED',
    "heldAt" TIMESTAMP(3),
    "holdReason" "WebhookHold",
    "heldEventCount" INTEGER NOT NULL DEFAULT 0,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "failingSince" TIMESTAMP(3),
    "lastSucceededAt" TIMESTAMP(3),
    "createdByUserId" TEXT NOT NULL,
    "updatedByUserId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Webhook_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "WebhookDelivery" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "webhookId" TEXT NOT NULL,
    "cause" "WebhookDeliveryCause" NOT NULL,
    "eventName" TEXT NOT NULL,
    "entityType" TEXT,
    "entityId" TEXT,
    "executionId" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "payloadJson" TEXT NOT NULL,
    "status" "WebhookDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3),
    "failureCode" "WebhookDeliveryFailure",
    "httpStatus" INTEGER,
    "sentAgainFromId" TEXT,
    "sentAgainByUserId" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "WebhookDelivery_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "WebhookDeliveryAttempt" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "deliveryId" TEXT NOT NULL,
    "attemptNumber" INTEGER NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),
    "httpStatus" INTEGER,
    "elapsedMs" INTEGER,
    "failureCode" "WebhookDeliveryFailure",

    CONSTRAINT "WebhookDeliveryAttempt_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Webhook_tenantId_deletedAt_status_idx" ON "Webhook"("tenantId", "deletedAt", "status");
CREATE INDEX "Webhook_tenantId_projectId_idx" ON "Webhook"("tenantId", "projectId");
CREATE UNIQUE INDEX "Webhook_id_tenantId_key" ON "Webhook"("id", "tenantId");
CREATE INDEX "WebhookDelivery_tenantId_webhookId_createdAt_id_idx" ON "WebhookDelivery"("tenantId", "webhookId", "createdAt" DESC, "id");
CREATE INDEX "WebhookDelivery_tenantId_webhookId_status_createdAt_idx" ON "WebhookDelivery"("tenantId", "webhookId", "status", "createdAt");
CREATE INDEX "WebhookDelivery_tenantId_createdAt_idx" ON "WebhookDelivery"("tenantId", "createdAt");
CREATE UNIQUE INDEX "WebhookDelivery_id_tenantId_key" ON "WebhookDelivery"("id", "tenantId");
CREATE INDEX "WebhookDeliveryAttempt_tenantId_deliveryId_idx" ON "WebhookDeliveryAttempt"("tenantId", "deliveryId");
CREATE UNIQUE INDEX "WebhookDeliveryAttempt_deliveryId_attemptNumber_key" ON "WebhookDeliveryAttempt"("deliveryId", "attemptNumber");

ALTER TABLE "Webhook" ADD CONSTRAINT "Webhook_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Webhook" ADD CONSTRAINT "Webhook_projectId_tenantId_fkey" FOREIGN KEY ("projectId", "tenantId") REFERENCES "Project"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_webhookId_tenantId_fkey" FOREIGN KEY ("webhookId", "tenantId") REFERENCES "Webhook"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WebhookDeliveryAttempt" ADD CONSTRAINT "WebhookDeliveryAttempt_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WebhookDeliveryAttempt" ADD CONSTRAINT "WebhookDeliveryAttempt_deliveryId_tenantId_fkey" FOREIGN KEY ("deliveryId", "tenantId") REFERENCES "WebhookDelivery"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── 2) What Prisma cannot declare ────────────────────────────────

-- A webhook: a name of 1 to 100 characters, a host, its encrypted URL and
-- secrets (ciphertext only), the previous secret's two columns and the hold's
-- both or neither, at least one event and at most 64, and its counters.
ALTER TABLE "Webhook" ADD CONSTRAINT "Webhook_name_length" CHECK (char_length("name") BETWEEN 1 AND 100);
ALTER TABLE "Webhook" ADD CONSTRAINT "Webhook_host_length" CHECK (char_length("urlHost") BETWEEN 1 AND 253);
ALTER TABLE "Webhook" ADD CONSTRAINT "Webhook_secrets_ciphertext"
    CHECK ("urlEncrypted" ~ '^v[12]:' AND "signingSecretEncrypted" ~ '^v[12]:'
        AND ("previousSigningSecretEncrypted" IS NULL OR "previousSigningSecretEncrypted" ~ '^v[12]:'));
ALTER TABLE "Webhook" ADD CONSTRAINT "Webhook_previous_secret_both_or_neither"
    CHECK (("previousSigningSecretEncrypted" IS NULL) = ("previousSigningSecretEndsAt" IS NULL));
ALTER TABLE "Webhook" ADD CONSTRAINT "Webhook_hold_both_or_neither" CHECK (("heldAt" IS NULL) = ("holdReason" IS NULL));
ALTER TABLE "Webhook" ADD CONSTRAINT "Webhook_events_present"
    CHECK ("eventNames" IS NOT NULL AND cardinality("eventNames") BETWEEN 1 AND 64);
ALTER TABLE "Webhook" ADD CONSTRAINT "Webhook_counters_nonnegative"
    CHECK ("heldEventCount" >= 0 AND "consecutiveFailures" >= 0 AND "version" >= 1);

-- A delivery: its id the shape `computeDeliveryId` writes, its payload
-- ciphertext only, its attempts 0 to 8, a lease only while SENDING, a failure
-- code only once FAILED or CANCELLED, "Send again"'s two columns only on a
-- delivery that is one, a status code a status code.
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_key_shape" CHECK ("idempotencyKey" ~ '^whd_[0-9a-f]{32}$');
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_event_shape" CHECK ("eventName" ~ '^[A-Z][A-Z_]{1,63}$');
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_payload_ciphertext" CHECK ("payloadJson" ~ '^v[12]:');
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_attempts_range" CHECK ("attemptCount" BETWEEN 0 AND 8);
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_lease_while_sending" CHECK (("status" = 'SENDING') = ("leaseUntil" IS NOT NULL));
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_failure_when_ended"
    CHECK ("failureCode" IS NULL OR "status" IN ('FAILED', 'CANCELLED'));
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_sent_again_whole"
    CHECK (("cause" = 'SENT_AGAIN') = ("sentAgainFromId" IS NOT NULL) AND ("sentAgainFromId" IS NULL) = ("sentAgainByUserId" IS NULL));
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_http_status_range" CHECK ("httpStatus" IS NULL OR "httpStatus" BETWEEN 100 AND 599);

ALTER TABLE "WebhookDeliveryAttempt" ADD CONSTRAINT "WebhookDeliveryAttempt_number_range" CHECK ("attemptNumber" BETWEEN 1 AND 8);
ALTER TABLE "WebhookDeliveryAttempt" ADD CONSTRAINT "WebhookDeliveryAttempt_http_status_range" CHECK ("httpStatus" IS NULL OR "httpStatus" BETWEEN 100 AND 599);
ALTER TABLE "WebhookDeliveryAttempt" ADD CONSTRAINT "WebhookDeliveryAttempt_elapsed_nonnegative" CHECK ("elapsedMs" IS NULL OR "elapsedMs" >= 0);

-- The map's rule 17: one first send per webhook and event. "Send again"
-- repeats the id on a row of its own, so the unique leaves it out; the
-- dispatch's `createMany({ skipDuplicates: true })` on this index makes a
-- re-dispatched event queue nothing twice.
CREATE UNIQUE INDEX "WebhookDelivery_first_send_once" ON "WebhookDelivery"("webhookId", "idempotencyKey")
    WHERE "cause" <> 'SENT_AGAIN';

-- The sweep's two reads (the map's "Performance": "due deliveries" on a
-- partial index over PENDING by `nextAttemptAt`), each tenant-leading.
CREATE INDEX "WebhookDelivery_due" ON "WebhookDelivery"("tenantId", "nextAttemptAt") WHERE "status" = 'PENDING';
CREATE INDEX "WebhookDelivery_sending" ON "WebhookDelivery"("tenantId", "leaseUntil") WHERE "status" = 'SENDING';

-- ─── 3) Grants and row-level security ─────────────────────────────
-- No DELETE on a webhook: it is deleted softly, and goes with its project's
-- or its workspace's cascade, which runs as the table owner. DELETE on a
-- delivery for the purge (rule 22), which runs as the workspace's system user
-- in its own context; attempts go with their delivery.
GRANT SELECT, INSERT, UPDATE ON "Webhook" TO app_user;
REVOKE DELETE, TRUNCATE ON "Webhook" FROM app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON "WebhookDelivery" TO app_user;
GRANT SELECT, INSERT, UPDATE ON "WebhookDeliveryAttempt" TO app_user;
REVOKE DELETE, TRUNCATE ON "WebhookDeliveryAttempt" FROM app_user;

ALTER TABLE "Webhook" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Webhook" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Webhook"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "Webhook"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "Webhook"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "WebhookDelivery" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WebhookDelivery" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "WebhookDelivery"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "WebhookDelivery"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "WebhookDelivery"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "WebhookDeliveryAttempt" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WebhookDeliveryAttempt" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "WebhookDeliveryAttempt"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "WebhookDeliveryAttempt"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "WebhookDeliveryAttempt"
    USING (current_setting('role') != 'app_user');

-- A held webhook's bell is in-app only (the map's "The model": WEBHOOK_HELD,
-- bell only).
ALTER TABLE "NotificationPreference" DROP CONSTRAINT "NotificationPreference_in_app_only_types";
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_in_app_only_types"
    CHECK ("type" NOT IN ('CALENDAR_CHANGE_NOT_APPLIED', 'TIME_OFF_CHANGED_BY_OTHER', 'FILE_QUARANTINED', 'FILE_UNCHECKED', 'AUTOMATION_RULE_HELD', 'AUTOMATION_LIMIT_REACHED', 'AUTOMATION_AUTHOR_LEFT', 'API_KEY_REVOKED', 'WEBHOOK_HELD') OR "emailDelivery" = 'OFF');
