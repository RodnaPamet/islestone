-- Sub-phase 5.1d: schedules, webhooks and review steps
-- (docs/porting/maps/5.1.md, "The model", "Recurring rules" and "Actions";
-- owner decisions 620, 627, 632, 633 and 659).
--
-- A rule whose trigger a schedule drives (the three date triggers and the
-- recurring rule's `RULE_SCHEDULE_FIRED`) holds its schedule in
-- `scheduleConfigJson`, and no other rule does (CHECK). A recurring rule's
-- next fire is `nextFireAt`, written only by a save and by the recurring
-- sweep's conditional claim; it is NULL unless the rule is an On recurring
-- rule (CHECK). The sweep reads due rules across workspaces on
-- `AutomationRule_nextFireAt_idx`.
--
-- `AutomationReviewStepAddition` records that a rule's "Add review step"
-- added a step to one round, so a rule adds one at most once per round
-- (decision 627) whatever a person then does to the step. It cascades with the
-- rule and with the round (the item's purge), and is a tenant table with
-- row-level security, FORCE and its own grant.

-- AlterTable
ALTER TABLE "AutomationRule" ADD COLUMN     "nextFireAt" TIMESTAMP(3),
ADD COLUMN     "scheduleConfigJson" JSONB;

-- CreateTable
CREATE TABLE "AutomationReviewStepAddition" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "roundId" TEXT NOT NULL,
    "workItemId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AutomationReviewStepAddition_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AutomationRule_nextFireAt_idx" ON "AutomationRule"("nextFireAt");

-- CreateIndex
CREATE INDEX "AutomationReviewStepAddition_ruleId_tenantId_idx" ON "AutomationReviewStepAddition"("ruleId", "tenantId");

-- CreateIndex
CREATE INDEX "AutomationReviewStepAddition_roundId_workItemId_tenantId_idx" ON "AutomationReviewStepAddition"("roundId", "workItemId", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "AutomationReviewStepAddition_tenantId_ruleId_roundId_key" ON "AutomationReviewStepAddition"("tenantId", "ruleId", "roundId");

-- AddForeignKey
ALTER TABLE "AutomationReviewStepAddition" ADD CONSTRAINT "AutomationReviewStepAddition_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationReviewStepAddition" ADD CONSTRAINT "AutomationReviewStepAddition_ruleId_tenantId_fkey" FOREIGN KEY ("ruleId", "tenantId") REFERENCES "AutomationRule"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationReviewStepAddition" ADD CONSTRAINT "AutomationReviewStepAddition_roundId_workItemId_tenantId_fkey" FOREIGN KEY ("roundId", "workItemId", "tenantId") REFERENCES "WorkItemReviewRound"("id", "workItemId", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── CHECKs ──────────────────────────────────────────────────────────
-- No rule on these triggers exists before this migration: the save refused
-- them as reserved (`TRIGGER_RESERVED`) until 5.1d.
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_schedule_iff_trigger"
    CHECK (("scheduleConfigJson" IS NOT NULL) = ("triggerEvent" IN ('WORK_ITEM_DUE', 'CYCLE_STARTED', 'MILESTONE_DUE', 'RULE_SCHEDULE_FIRED')));
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_schedule_object"
    CHECK ("scheduleConfigJson" IS NULL OR jsonb_typeof("scheduleConfigJson") = 'object');
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_next_fire_recurring_only"
    CHECK ("nextFireAt" IS NULL OR ("triggerEvent" = 'RULE_SCHEDULE_FIRED' AND "status" = 'ENABLED'));

-- ── Grants ──────────────────────────────────────────────────────────
-- DELETE for the cascades' sake only as the owner; the action never deletes
-- a record, so app_user holds none.
GRANT SELECT, INSERT ON "AutomationReviewStepAddition" TO app_user;
REVOKE UPDATE, DELETE, TRUNCATE ON "AutomationReviewStepAddition" FROM app_user;

-- ── Row-level security ──────────────────────────────────────────────
ALTER TABLE "AutomationReviewStepAddition" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AutomationReviewStepAddition" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AutomationReviewStepAddition"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "AutomationReviewStepAddition"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "AutomationReviewStepAddition"
    USING (current_setting('role') != 'app_user');
