-- Sub-phase 5.1a: the automation engine (docs/porting/maps/5.1.md, "The
-- model"; ADR 0019; owner decisions 612 to 634).
--
-- `AutomationRule`: one trigger, its conditions and one action (decision
-- 612), the workspace's or one project's (decision 616, a composite key
-- cascading with the project's hard delete), its configuration ENCRYPTED by
-- the field manifest (a ciphertext shape by CHECK), its name and
-- description sanitised plaintext. Archive is the delete: `app_user` holds
-- no DELETE. A hold is its time and reason together. The Next and Otherwise
-- rules are composite keys `ON DELETE SET NULL` on their own column, so a
-- project's purge leaves a workspace rule that named one of its rules.
--
-- `AutomationExecution`: one rule run for one event, claimed by its insert
-- (the workspace's unique idempotency key), kept 90 days (decision 628) and
-- purged as the workspace's system user (`app_user` holds DELETE). Its depth
-- is 0 to 5 (decision 621).
--
-- `AutomationCreatedWorkItem` (decision 626), `TenantAutomationSettings`
-- (the limits of decision 622, at most the defaults) and
-- `TenantAutomationUsage` (executions counted per hour).
--
-- Every table carries `tenantId`, a tenant-leading index, the RLS policies
-- with FORCE and its own grant. The preference CHECKs gain the four new
-- notification types: `AUTOMATION_NOTICE` may be mailed at once (decision
-- 624); the other three are bell only.

-- CreateEnum
CREATE TYPE "AutomationRuleStatus" AS ENUM ('DRAFT', 'ENABLED', 'DISABLED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "AutomationRuleHold" AS ENUM ('REPEATED_FAILURES', 'PROJECT_ARCHIVED', 'SETTING_GONE');

-- CreateEnum
CREATE TYPE "AutomationActionType" AS ENUM ('NOTIFY', 'CREATE_WORK_ITEM', 'SET_FIELD', 'ASSIGN', 'ADD_COMMENT');

-- CreateEnum
CREATE TYPE "AutomationExecutionStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED', 'TIMED_OUT');

-- CreateEnum
CREATE TYPE "AutomationExecutionCause" AS ENUM ('EVENT', 'NEXT_RULE', 'MANUAL');

-- CreateTable
CREATE TABLE "AutomationRule" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "projectId" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "status" "AutomationRuleStatus" NOT NULL DEFAULT 'DRAFT',
    "heldAt" TIMESTAMP(3),
    "holdReason" "AutomationRuleHold",
    "triggerEvent" TEXT NOT NULL,
    "triggerFilterJson" JSONB,
    "conditionJson" JSONB,
    "actionType" "AutomationActionType" NOT NULL,
    "actionConfigJson" TEXT NOT NULL,
    "nextRuleId" TEXT,
    "elseRuleId" TEXT,
    "nextRuleDelayMinutes" INTEGER NOT NULL DEFAULT 0,
    "timeoutMinutes" INTEGER,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "lastExecutedAt" TIMESTAMP(3),
    "createdByUserId" TEXT NOT NULL,
    "updatedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "AutomationRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AutomationExecution" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "ruleVersion" INTEGER NOT NULL,
    "triggerEvent" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "rootExecutionId" TEXT,
    "sourceExecutionId" TEXT,
    "depth" INTEGER NOT NULL DEFAULT 0,
    "triggeredBy" "AutomationExecutionCause" NOT NULL,
    "triggeredByUserId" TEXT,
    "status" "AutomationExecutionStatus" NOT NULL DEFAULT 'PENDING',
    "failureReason" TEXT,
    "failureDetail" TEXT,
    "outcomeJson" JSONB,
    "payloadJson" JSONB NOT NULL,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AutomationExecution_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AutomationCreatedWorkItem" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "sourceEntityId" TEXT NOT NULL,
    "workItemId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AutomationCreatedWorkItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TenantAutomationSettings" (
    "tenantId" TEXT NOT NULL,
    "workspaceHourlyLimit" INTEGER NOT NULL DEFAULT 5000,
    "ruleHourlyLimit" INTEGER NOT NULL DEFAULT 500,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenantAutomationSettings_pkey" PRIMARY KEY ("tenantId")
);

-- CreateTable
CREATE TABLE "TenantAutomationUsage" (
    "tenantId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "hourStart" TIMESTAMP(3) NOT NULL,
    "executionCount" INTEGER NOT NULL DEFAULT 0,
    "limitBellAt" TIMESTAMP(3),

    CONSTRAINT "TenantAutomationUsage_pkey" PRIMARY KEY ("tenantId","scope","hourStart")
);

-- CreateIndex
CREATE INDEX "AutomationRule_tenantId_triggerEvent_status_idx" ON "AutomationRule"("tenantId", "triggerEvent", "status");

-- CreateIndex
CREATE INDEX "AutomationRule_tenantId_projectId_idx" ON "AutomationRule"("tenantId", "projectId");

-- CreateIndex
CREATE INDEX "AutomationRule_nextRuleId_tenantId_idx" ON "AutomationRule"("nextRuleId", "tenantId");

-- CreateIndex
CREATE INDEX "AutomationRule_elseRuleId_tenantId_idx" ON "AutomationRule"("elseRuleId", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "AutomationRule_id_tenantId_key" ON "AutomationRule"("id", "tenantId");

-- CreateIndex
CREATE INDEX "AutomationExecution_tenantId_createdAt_idx" ON "AutomationExecution"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "AutomationExecution_tenantId_ruleId_createdAt_idx" ON "AutomationExecution"("tenantId", "ruleId", "createdAt");

-- CreateIndex
CREATE INDEX "AutomationExecution_tenantId_rootExecutionId_ruleId_entityI_idx" ON "AutomationExecution"("tenantId", "rootExecutionId", "ruleId", "entityId");

-- CreateIndex
CREATE INDEX "AutomationExecution_tenantId_status_startedAt_idx" ON "AutomationExecution"("tenantId", "status", "startedAt");

-- CreateIndex
CREATE INDEX "AutomationExecution_ruleId_tenantId_idx" ON "AutomationExecution"("ruleId", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "AutomationExecution_tenantId_idempotencyKey_key" ON "AutomationExecution"("tenantId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "AutomationCreatedWorkItem_tenantId_ruleId_sourceEntityId_idx" ON "AutomationCreatedWorkItem"("tenantId", "ruleId", "sourceEntityId");

-- CreateIndex
CREATE INDEX "AutomationCreatedWorkItem_ruleId_tenantId_idx" ON "AutomationCreatedWorkItem"("ruleId", "tenantId");

-- CreateIndex
CREATE INDEX "AutomationCreatedWorkItem_workItemId_tenantId_idx" ON "AutomationCreatedWorkItem"("workItemId", "tenantId");

-- AddForeignKey
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_projectId_tenantId_fkey" FOREIGN KEY ("projectId", "tenantId") REFERENCES "Project"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_nextRuleId_tenantId_fkey" FOREIGN KEY ("nextRuleId", "tenantId") REFERENCES "AutomationRule"("id", "tenantId") ON DELETE SET NULL ("nextRuleId") ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_elseRuleId_tenantId_fkey" FOREIGN KEY ("elseRuleId", "tenantId") REFERENCES "AutomationRule"("id", "tenantId") ON DELETE SET NULL ("elseRuleId") ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "AutomationExecution" ADD CONSTRAINT "AutomationExecution_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationExecution" ADD CONSTRAINT "AutomationExecution_ruleId_tenantId_fkey" FOREIGN KEY ("ruleId", "tenantId") REFERENCES "AutomationRule"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationCreatedWorkItem" ADD CONSTRAINT "AutomationCreatedWorkItem_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationCreatedWorkItem" ADD CONSTRAINT "AutomationCreatedWorkItem_ruleId_tenantId_fkey" FOREIGN KEY ("ruleId", "tenantId") REFERENCES "AutomationRule"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationCreatedWorkItem" ADD CONSTRAINT "AutomationCreatedWorkItem_workItemId_tenantId_fkey" FOREIGN KEY ("workItemId", "tenantId") REFERENCES "WorkItem"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TenantAutomationSettings" ADD CONSTRAINT "TenantAutomationSettings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TenantAutomationUsage" ADD CONSTRAINT "TenantAutomationUsage_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── CHECKs ──────────────────────────────────────────────────────────
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_name_length" CHECK (char_length("name") BETWEEN 1 AND 120);
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_description_length" CHECK ("description" IS NULL OR char_length("description") <= 1000);
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_trigger_event_shape" CHECK ("triggerEvent" ~ '^[A-Z][A-Z_]{1,63}$');
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_config_ciphertext" CHECK ("actionConfigJson" ~ '^v[12]:');
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_hold_both_or_neither" CHECK (("heldAt" IS NULL) = ("holdReason" IS NULL));
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_next_delay_range" CHECK ("nextRuleDelayMinutes" BETWEEN 0 AND 10080);
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_timeout_range" CHECK ("timeoutMinutes" IS NULL OR "timeoutMinutes" BETWEEN 1 AND 1440);
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_failures_nonnegative" CHECK ("consecutiveFailures" >= 0);
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_version_positive" CHECK ("version" >= 1);
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_not_own_next" CHECK ("nextRuleId" IS NULL OR "nextRuleId" <> "id");
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_not_own_else" CHECK ("elseRuleId" IS NULL OR "elseRuleId" <> "id");
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_archived_is_deleted" CHECK (("status" = 'ARCHIVED') = ("deletedAt" IS NOT NULL));

ALTER TABLE "AutomationExecution" ADD CONSTRAINT "AutomationExecution_depth_range" CHECK ("depth" BETWEEN 0 AND 6);
ALTER TABLE "AutomationExecution" ADD CONSTRAINT "AutomationExecution_failure_code" CHECK ("failureReason" IS NULL OR "failureReason" ~ '^[A-Z][A-Z_]{1,63}$');
ALTER TABLE "AutomationExecution" ADD CONSTRAINT "AutomationExecution_failure_detail_length" CHECK ("failureDetail" IS NULL OR char_length("failureDetail") <= 500);
ALTER TABLE "AutomationExecution" ADD CONSTRAINT "AutomationExecution_payload_object" CHECK (jsonb_typeof("payloadJson") = 'object');
ALTER TABLE "AutomationExecution" ADD CONSTRAINT "AutomationExecution_manual_names_person" CHECK (("triggeredBy" = 'MANUAL') = ("triggeredByUserId" IS NOT NULL));
ALTER TABLE "AutomationExecution" ADD CONSTRAINT "AutomationExecution_root_with_source" CHECK (("rootExecutionId" IS NULL) = ("sourceExecutionId" IS NULL));

ALTER TABLE "TenantAutomationSettings" ADD CONSTRAINT "TenantAutomationSettings_workspace_limit_range" CHECK ("workspaceHourlyLimit" BETWEEN 1 AND 5000);
ALTER TABLE "TenantAutomationSettings" ADD CONSTRAINT "TenantAutomationSettings_rule_limit_range" CHECK ("ruleHourlyLimit" BETWEEN 1 AND 500);
ALTER TABLE "TenantAutomationSettings" ADD CONSTRAINT "TenantAutomationSettings_version_positive" CHECK ("version" >= 1);

ALTER TABLE "TenantAutomationUsage" ADD CONSTRAINT "TenantAutomationUsage_scope_shape" CHECK ("scope" = 'workspace' OR "scope" ~ '^rule:[a-z0-9]{1,64}$');
ALTER TABLE "TenantAutomationUsage" ADD CONSTRAINT "TenantAutomationUsage_count_nonnegative" CHECK ("executionCount" >= 0);

-- ── Grants: archive is a rule's delete; executions, records and counts are purged ──
-- No DELETE on a rule or the settings row: a rule is archived, the settings
-- row changed (their rows go only with the workspace's cascade, as the
-- owner). The REVOKE is explicit because the database's default privileges
-- grant DELETE on every new table (20261119120000_tenancy_core).
GRANT SELECT, INSERT, UPDATE ON "AutomationRule" TO app_user;
REVOKE DELETE, TRUNCATE ON "AutomationRule" FROM app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON "AutomationExecution" TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON "AutomationCreatedWorkItem" TO app_user;
GRANT SELECT, INSERT, UPDATE ON "TenantAutomationSettings" TO app_user;
REVOKE DELETE, TRUNCATE ON "TenantAutomationSettings" FROM app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON "TenantAutomationUsage" TO app_user;

-- ── Row-level security ──────────────────────────────────────────────
ALTER TABLE "AutomationRule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AutomationRule" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AutomationRule"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "AutomationRule"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "AutomationRule"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "AutomationExecution" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AutomationExecution" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AutomationExecution"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "AutomationExecution"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "AutomationExecution"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "AutomationCreatedWorkItem" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AutomationCreatedWorkItem" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AutomationCreatedWorkItem"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "AutomationCreatedWorkItem"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "AutomationCreatedWorkItem"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "TenantAutomationSettings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TenantAutomationSettings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TenantAutomationSettings"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "TenantAutomationSettings"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "TenantAutomationSettings"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "TenantAutomationUsage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TenantAutomationUsage" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TenantAutomationUsage"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "TenantAutomationUsage"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "TenantAutomationUsage"
    USING (current_setting('role') != 'app_user');

-- ── Notification preferences (decisions 622 to 624 and 631) ─────────
-- `AUTOMATION_NOTICE` may be mailed at once; the three rule bells are bell
-- only (`IMMEDIATE_EMAIL_TYPES` and `IN_APP_ONLY_TYPES` in
-- src/lib/notifications/preferences.ts hold the same lists).
ALTER TABLE "NotificationPreference" DROP CONSTRAINT "NotificationPreference_immediate_types";
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_immediate_types"
    CHECK ("emailDelivery" <> 'IMMEDIATE' OR "type" IN ('WORK_ITEM_ASSIGNED', 'WORK_ITEM_WAITING_ON', 'WORK_ITEM_MENTIONED', 'WORK_ITEM_REVIEW_REQUESTED', 'WORK_ITEM_REVIEW_RETURNED', 'TIMESHEET_RETURNED', 'PAGE_MENTIONED', 'CHECKLIST_SIGN_OFF_REQUESTED', 'CHECKLIST_RECORD_COMPLETED', 'AUTOMATION_NOTICE'));

ALTER TABLE "NotificationPreference" DROP CONSTRAINT "NotificationPreference_in_app_only_types";
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_in_app_only_types"
    CHECK ("type" NOT IN ('CALENDAR_CHANGE_NOT_APPLIED', 'TIME_OFF_CHANGED_BY_OTHER', 'FILE_QUARANTINED', 'FILE_UNCHECKED', 'AUTOMATION_RULE_HELD', 'AUTOMATION_LIMIT_REACHED', 'AUTOMATION_AUTHOR_LEFT') OR "emailDelivery" = 'OFF');
