-- Sub-phase 4.1c: mentions, embeds and links (docs/porting/maps/4.1.md,
-- "Work-item mentions and embeds (decision 353; 4.1c)", "Person mentions
-- (decision 354; 4.1c)" and "Notifications (decision 364)"; ADR 0015 §6 and
-- §11; ADR 0002 (Mention's two parents, Notification.pageId); owner decisions
-- 353, 354 and 364).
--
--   1. `Mention` takes a second parent: `workItemId` nullable, `pageId` added
--      with `(pageId, tenantId)` → `Page`, cascading; exactly one parent by
--      CHECK; one row per page and person for a page body (a partial unique).
--   2. `Notification.pageId`, `(pageId, tenantId)` → `Page`, `ON DELETE SET
--      NULL ("pageId")`: a purged page leaves the bell row.
--   3. `PageWatcher` (decision 364) and `PageItemMention` (decision 353),
--      each a tenant table with its grants and the canonical RLS.
--   4. Immediate email is offered for a page mention (decision 364): the
--      preference CHECK is widened. The value was added in
--      20270102120000_notification_type_page_mentioned, which has committed.
--   5. Every live page's creator who is still an ACTIVE member watches it
--      (decision 364: "the creator watches"; pages created before 4.1c).
--
-- The previous image keeps working: every read of `Mention` it makes names a
-- work item, so a page row never meets its code; it never reads the new
-- tables or column, and the CHECK only widens.

-- ─── 1) Mention: a work item or a page ────────────────────────────

ALTER TABLE "Mention" ADD COLUMN "pageId" TEXT,
ALTER COLUMN "workItemId" DROP NOT NULL;

CREATE INDEX "Mention_tenantId_pageId_idx" ON "Mention"("tenantId", "pageId");

ALTER TABLE "Mention" ADD CONSTRAINT "Mention_pageId_tenantId_fkey" FOREIGN KEY ("pageId", "tenantId") REFERENCES "Page"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- Exactly one parent (ADR 0002: a mention is of a work item's text or a page's).
ALTER TABLE "Mention" ADD CONSTRAINT "Mention_one_parent"
    CHECK (("workItemId" IS NULL) <> ("pageId" IS NULL));

-- One row per page body and person (page comments' rows, with `commentId`
-- set, are 4.1d's). The description's partial unique already holds work
-- items: a page row's NULL `workItemId` never collides there.
CREATE UNIQUE INDEX "Mention_one_per_page_person"
    ON "Mention" ("tenantId", "pageId", "mentionedUserId") WHERE "pageId" IS NOT NULL AND "commentId" IS NULL;

-- ─── 2) Notification.pageId ───────────────────────────────────────

ALTER TABLE "Notification" ADD COLUMN "pageId" TEXT;

CREATE INDEX "Notification_tenantId_pageId_idx" ON "Notification"("tenantId", "pageId");

-- A purged page clears only the page link: the row's `tenantId` stays.
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_pageId_tenantId_fkey" FOREIGN KEY ("pageId", "tenantId") REFERENCES "Page"("id", "tenantId") ON DELETE SET NULL ("pageId") ON UPDATE NO ACTION;

-- ─── 3) PageWatcher and PageItemMention ───────────────────────────

CREATE TABLE "PageWatcher" (
    "tenantId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PageWatcher_pkey" PRIMARY KEY ("tenantId","pageId","userId")
);

CREATE TABLE "PageItemMention" (
    "tenantId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "workItemId" TEXT NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PageItemMention_pkey" PRIMARY KEY ("tenantId","pageId","workItemId")
);

CREATE INDEX "PageWatcher_tenantId_userId_idx" ON "PageWatcher"("tenantId", "userId");

CREATE INDEX "PageItemMention_tenantId_workItemId_idx" ON "PageItemMention"("tenantId", "workItemId");

ALTER TABLE "PageWatcher" ADD CONSTRAINT "PageWatcher_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PageWatcher" ADD CONSTRAINT "PageWatcher_pageId_tenantId_fkey" FOREIGN KEY ("pageId", "tenantId") REFERENCES "Page"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- A removed member stops watching.
ALTER TABLE "PageWatcher" ADD CONSTRAINT "PageWatcher_tenantId_userId_fkey" FOREIGN KEY ("tenantId", "userId") REFERENCES "TenantMembership"("tenantId", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PageItemMention" ADD CONSTRAINT "PageItemMention_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PageItemMention" ADD CONSTRAINT "PageItemMention_pageId_tenantId_fkey" FOREIGN KEY ("pageId", "tenantId") REFERENCES "Page"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- A purged item leaves every page that named it (the chip then reads "No access").
ALTER TABLE "PageItemMention" ADD CONSTRAINT "PageItemMention_workItemId_tenantId_fkey" FOREIGN KEY ("workItemId", "tenantId") REFERENCES "WorkItem"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

GRANT SELECT, INSERT, UPDATE, DELETE ON "PageWatcher" TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON "PageItemMention" TO app_user;

ALTER TABLE "PageWatcher" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PageWatcher" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PageWatcher"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "PageWatcher"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "PageWatcher"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "PageItemMention" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PageItemMention" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PageItemMention"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "PageItemMention"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "PageItemMention"
    USING (current_setting('role') != 'app_user');

-- ─── 4) Immediate email for a page mention ────────────────────────

ALTER TABLE "NotificationPreference" DROP CONSTRAINT "NotificationPreference_immediate_types";
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_immediate_types"
    CHECK ("emailDelivery" <> 'IMMEDIATE' OR "type" IN ('WORK_ITEM_ASSIGNED', 'WORK_ITEM_WAITING_ON', 'WORK_ITEM_MENTIONED', 'WORK_ITEM_REVIEW_REQUESTED', 'WORK_ITEM_REVIEW_RETURNED', 'TIMESHEET_RETURNED', 'PAGE_MENTIONED'));

-- ─── 5) Creators watch the pages they made ────────────────────────

INSERT INTO "PageWatcher" ("tenantId", "pageId", "userId", "createdAt")
SELECT p."tenantId", p."id", p."createdByUserId", CURRENT_TIMESTAMP
FROM "Page" p
JOIN "TenantMembership" m ON m."tenantId" = p."tenantId" AND m."userId" = p."createdByUserId" AND m."status" = 'ACTIVE'
WHERE p."deletedAt" IS NULL
ON CONFLICT DO NOTHING;
