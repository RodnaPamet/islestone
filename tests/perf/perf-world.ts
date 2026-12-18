/**
 * The seeded workspace the `perf` project measures (Hardening H2a,
 * docs/performance.md): `perf-<PERF_SHAPE>` from `scripts/seed-scale/`, read
 * once with a plain client on the direct connection. The heavy member (Zipf
 * rank 0, `member003@…`) is the caller, as My Work's heaviest user; the
 * "project" is the first one, the "big project" the largest (20,000 items at
 * 100k).
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import { resolveMemberContext } from '@/app-layer/context-system';
import type { RequestContext } from '@/app-layer/types';
import { hashForLookup } from '@/lib/security/encryption';

export interface PerfWorld {
    shape: string;
    tenantId: string;
    slug: string;
    ctx: RequestContext;
    heavyUserId: string;
    projectId: string;
    bigProjectId: string;
    teamId: string;
    /** "Todo" in the big project's team (the board column read). */
    stateId: string;
    labelId: string;
    selectFieldId: string;
    optionId: string;
    currentCycleId: string;
    milestoneId: string;
    /** A live item of the project with comments and sub-items. */
    itemId: string;
    /** A deep sub-item (for ancestors). */
    leafId: string;
    deletionId: string;
    /** The first work item type (a create's). */
    typeId: string;
    /** A cuid-shaped item id of the sibling workspace (never readable here). */
    siblingItemId: string;
    /** Sub-phase 3.4b: the live item with the most time entries (an item's time). */
    timeItemId: string;
    /** Sub-phase 3.4b: last week's Monday, a full week of the heavy member's time (My time). */
    timeWeek: string;
    /** Sub-phase 3.4c: an Owner of the workspace, who approves weeks (the Timesheets page, a decision). */
    approverCtx: RequestContext;
    /** Sub-phase 4.1a: the project's live page with the most live subpages (a tree read below the top level). */
    pageParentId: string;
    /** Sub-phase 4.1a: the project's deepest live page (the breadcrumb). */
    pageLeafId: string;
    /** Sub-phase 4.3a: the workspace's 100 most recently changed live items (a rows read's and an `ids` filter's batch). */
    changedItemIds: string[];
    /** Issue #137: the item the most pages and canvases name ("Mentioned in pages and canvases"). */
    mentionedItemId: string;
    /** Issue #137: 100 items the workspace's pages name, as a page's chips ask for them (the refs read). */
    namedItemIds: string[];
    /** Issue #137: 100 live pages and canvases that name items (page links' chips, the refs read). */
    namingPageIds: string[];
    /** Issue #137: the project's live page with the most live comments (the comments panel). */
    commentedPageId: string;
    /** Sub-phase 4.4b: the live item with the most live attachments, on it and its comments (the detail's attachments read). */
    attachmentItemId: string;
    /** The page holding the most live attachments, its comments' included (4.4c). */
    attachmentPageId: string;
    /** Sub-phase 4.5b: the seed's 30-check checklist of the project. */
    checklistId: string;
    /** Sub-phase 4.5b: the heavy member's Started record of the 300-check checklist (the record view). */
    recordId: string;
    /** Sub-phase 4.5b: its first check (a result write) and that check's result (the evidence reads). */
    recordCheckId: string;
    recordResultId: string;
    /** Sub-phase 4.5b: a result of the seed with a file of evidence, and that file. */
    evidenceResultId: string;
    evidenceFileId: string;
    /** Sub-phase 5.1d: the live automation rule with the most executions, and its trigger (the dispatcher's read). */
    automationRuleId: string;
    automationEvent: string;
    /** Sub-phase 4.5b: an item a record was carried out against. */
    recordItemId: string;
    /**
     * Sub-phase 5.4d: the heavy member's live comment address with the most received replies, on a live item of a
     * live, unarchived project (the webhook's read, the throttles, the job), and its token's stored hash.
     */
    commentAddressId: string;
    commentAddressTokenHash: string;
    commentAddressItemId: string;
    /**
     * Sub-phase 5.5a (decision 776; `scripts/seed-scale/imports.ts`): the seeded imports. `recentImportId` completed
     * five days ago and keeps its staged copy (the undo's walk reads its first page); `stoppedImportId` stopped half
     * way at `stoppedOrdinal`.
     */
    recentImportId: string;
    stoppedImportId: string;
    stoppedOrdinal: number;
    /** The recent import's source (a CSV file's SHA-256), 100 of its items' source ids and keys and those items' recorded comments' ids. */
    importSourceWorkspaceId: string;
    importItemSourceIds: string[];
    importItemSourceKeys: string[];
    importCommentSourceIds: string[];
    /** The live item of a live, unarchived project with the most imported changes (an item's Activity). */
    importedChangeItemId: string;
}

export function perfShape(): string {
    return process.env.PERF_SHAPE || '10k';
}

/** A plain client on the direct connection: fixture reads, never measured. */
export function directClient(): PrismaClient {
    const url = process.env.DIRECT_DATABASE_URL;
    if (!url) throw new Error('perf: DIRECT_DATABASE_URL is not set');
    return new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 2 }) });
}

const one = async <T>(db: PrismaClient, sql: string, ...params: unknown[]): Promise<T> => {
    const rows = await db.$queryRawUnsafe<T[]>(sql, ...params);
    if (rows.length === 0) throw new Error(`perf: the seeded database has no row for: ${sql.slice(0, 120)}`);
    return rows[0]!;
};

export async function loadPerfWorld(db: PrismaClient): Promise<PerfWorld> {
    const shape = perfShape();
    const slug = `perf-${shape}`;
    const tenant = await one<{ id: string }>(db, `SELECT "id" FROM "Tenant" WHERE "slug" = $1`, slug);
    const sibling = await one<{ id: string }>(db, `SELECT w."id" FROM "WorkItem" w JOIN "Tenant" t ON t."id" = w."tenantId" WHERE t."slug" = $1 LIMIT 1`, `${slug}-sibling`);
    const tenantId = tenant.id;
    const heavy = await one<{ id: string }>(db, `SELECT "id" FROM "User" WHERE "emailHash" = $1`, hashForLookup(`member003@${slug}.seed.invalid`));
    const project = await one<{ id: string; teamId: string }>(db, `SELECT "id", "teamId" FROM "Project" WHERE "tenantId" = $1 AND "keyPrefix" = 'AA'`, tenantId);
    const big = await one<{ projectId: string; teamId: string }>(
        db,
        `SELECT "projectId", "teamId" FROM "WorkItem" WHERE "tenantId" = $1 GROUP BY "projectId", "teamId" ORDER BY count(*) DESC, "projectId" LIMIT 1`,
        tenantId,
    );
    const state = await one<{ id: string }>(db, `SELECT "id" FROM "WorkflowState" WHERE "tenantId" = $1 AND "teamId" = $2 AND "name" = 'Todo'`, tenantId, big.teamId);
    const label = await one<{ id: string }>(db, `SELECT "labelId" AS "id" FROM "WorkItemLabel" WHERE "tenantId" = $1 GROUP BY "labelId" ORDER BY count(*) DESC, "labelId" LIMIT 1`, tenantId);
    const field = await one<{ id: string }>(db, `SELECT "id" FROM "CustomField" WHERE "tenantId" = $1 AND "projectId" = $2 AND "type" = 'SELECT'`, tenantId, project.id);
    const option = await one<{ id: string }>(db, `SELECT "id" FROM "CustomFieldOption" WHERE "tenantId" = $1 AND "fieldId" = $2 ORDER BY "sortKey" LIMIT 1`, tenantId, field.id);
    const cycle = await one<{ id: string }>(
        db,
        `SELECT "id" FROM "Cycle" WHERE "tenantId" = $1 AND "teamId" = $2 AND "startsOn" <= CURRENT_DATE AND "endsOn" >= CURRENT_DATE`,
        tenantId,
        project.teamId,
    );
    const milestone = await one<{ id: string }>(db, `SELECT "id" FROM "Milestone" WHERE "tenantId" = $1 AND "projectId" = $2 ORDER BY "sortKey" LIMIT 1`, tenantId, project.id);
    const item = await one<{ id: string }>(
        db,
        `SELECT p."id" FROM "WorkItem" p
          WHERE p."tenantId" = $1 AND p."projectId" = $2 AND p."deletedAt" IS NULL
          ORDER BY (SELECT count(*) FROM "WorkItem" c WHERE c."parentId" = p."id") DESC,
                   (SELECT count(*) FROM "Comment" m WHERE m."workItemId" = p."id") DESC, p."id"
          LIMIT 1`,
        tenantId,
        project.id,
    );
    const leaf = await one<{ id: string }>(
        db,
        `SELECT c."id" FROM "WorkItem" c JOIN "WorkItem" p ON p."id" = c."parentId" AND p."parentId" IS NOT NULL
          WHERE c."tenantId" = $1 AND c."deletedAt" IS NULL ORDER BY c."id" LIMIT 1`,
        tenantId,
    );
    const deletion = await one<{ deletionId: string }>(db, `SELECT "deletionId" FROM "WorkItem" WHERE "tenantId" = $1 AND "deletionId" IS NOT NULL ORDER BY "deletionId" LIMIT 1`, tenantId);
    const type = await one<{ id: string }>(db, `SELECT "id" FROM "WorkItemType" WHERE "tenantId" = $1 ORDER BY "sortKey" LIMIT 1`, tenantId);
    const timeItem = await one<{ id: string }>(
        db,
        `SELECT t."workItemId" AS "id" FROM "TimeEntry" t JOIN "WorkItem" w ON w."id" = t."workItemId" AND w."deletedAt" IS NULL
          WHERE t."tenantId" = $1 GROUP BY t."workItemId" ORDER BY count(*) DESC, t."workItemId" LIMIT 1`,
        tenantId,
    );
    const pageParent = await one<{ id: string }>(
        db,
        `SELECT p."id" FROM "Page" p
          WHERE p."tenantId" = $1 AND p."projectId" = $2 AND p."deletedAt" IS NULL
          ORDER BY (SELECT count(*) FROM "Page" c WHERE c."parentId" = p."id" AND c."deletedAt" IS NULL) DESC, p."id"
          LIMIT 1`,
        tenantId,
        project.id,
    );
    const pageLeaf = await one<{ id: string }>(
        db,
        `WITH RECURSIVE down AS (
             SELECT "id", 1 AS level FROM "Page" WHERE "tenantId" = $1 AND "projectId" = $2 AND "parentId" IS NULL AND "deletedAt" IS NULL
             UNION ALL
             SELECT c."id", d.level + 1 FROM "Page" c JOIN down d ON c."parentId" = d."id" WHERE c."deletedAt" IS NULL AND d.level < 16)
         SELECT "id" FROM down ORDER BY level DESC, "id" LIMIT 1`,
        tenantId,
        project.id,
    );
    const changed = await db.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT "id" FROM "WorkItem" WHERE "tenantId" = $1 AND "deletedAt" IS NULL ORDER BY "updatedAt" DESC, "id" LIMIT 100`,
        tenantId,
    );
    if (changed.length === 0) throw new Error('perf: the workspace holds no live items');
    // Issue #137: the seed's page references and canvases.
    const mentioned = await one<{ id: string }>(
        db,
        `SELECT "workItemId" AS "id" FROM "PageItemMention" WHERE "tenantId" = $1 GROUP BY "workItemId" ORDER BY count(*) DESC, "workItemId" LIMIT 1`,
        tenantId,
    );
    const named = await db.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT DISTINCT "workItemId" AS "id" FROM "PageItemMention" WHERE "tenantId" = $1 ORDER BY "workItemId" LIMIT 100`,
        tenantId,
    );
    const naming = await db.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT DISTINCT m."pageId" AS "id" FROM "PageItemMention" m JOIN "Page" p ON p."id" = m."pageId" AND p."deletedAt" IS NULL
          WHERE m."tenantId" = $1 ORDER BY m."pageId" LIMIT 100`,
        tenantId,
    );
    if (named.length < 100 || naming.length < 100) throw new Error('perf: the seed holds fewer than 100 named items or naming pages (issue #137)');
    const commented = await one<{ id: string }>(
        db,
        `SELECT c."pageId" AS "id" FROM "Comment" c JOIN "Page" p ON p."id" = c."pageId" AND p."projectId" = $2
          WHERE c."tenantId" = $1 AND c."deletedAt" IS NULL GROUP BY c."pageId" ORDER BY count(*) DESC, c."pageId" LIMIT 1`,
        tenantId,
        project.id,
    );
    const attachmentPage = await one<{ id: string }>(
        db,
        `SELECT a."pageId" AS "id" FROM "Attachment" a JOIN "Page" g ON g."id" = a."pageId" AND g."tenantId" = a."tenantId"
          WHERE a."tenantId" = $1 AND a."pageId" IS NOT NULL AND a."deletedAt" IS NULL AND g."deletedAt" IS NULL
          GROUP BY a."pageId" ORDER BY count(*) DESC, a."pageId" LIMIT 1`,
        tenantId,
    );
    const attachmentItem = await one<{ id: string }>(
        db,
        `SELECT a."workItemId" AS "id" FROM "Attachment" a JOIN "WorkItem" w ON w."id" = a."workItemId" AND w."deletedAt" IS NULL
          WHERE a."tenantId" = $1 AND a."deletedAt" IS NULL GROUP BY a."workItemId" ORDER BY count(*) DESC, a."workItemId" LIMIT 1`,
        tenantId,
    );
    const checklist = await one<{ id: string }>(db, `SELECT "id" FROM "Checklist" WHERE "tenantId" = $1 AND "projectId" = $2 AND "name" = 'Handover inspection'`, tenantId, project.id);
    const record = await one<{ id: string }>(
        db,
        `SELECT w."id" FROM "ChecklistRecord" w JOIN "Checklist" c ON c."id" = w."checklistId"
          WHERE w."tenantId" = $1 AND c."name" = 'Full site inspection' AND w."status" = 'STARTED' ORDER BY w."id" LIMIT 1`,
        tenantId,
    );
    const recordResult = await one<{ id: string; checkId: string }>(
        db,
        `SELECT r."id", r."checkId" FROM "CheckResult" r JOIN "ChecklistCheck" c ON c."id" = r."checkId" WHERE r."tenantId" = $1 AND r."recordId" = $2 ORDER BY c."position" LIMIT 1`,
        tenantId,
        record.id,
    );
    const evidence = await one<{ checkResultId: string; storedFileId: string }>(
        db,
        `SELECT "checkResultId", "storedFileId" FROM "Attachment" WHERE "tenantId" = $1 AND "parent" = 'CHECK_RESULT' AND "deletedAt" IS NULL ORDER BY "id" LIMIT 1`,
        tenantId,
    );
    const recordItem = await one<{ id: string }>(db, `SELECT "workItemId" AS "id" FROM "ChecklistRecord" WHERE "tenantId" = $1 AND "workItemId" IS NOT NULL ORDER BY "id" LIMIT 1`, tenantId);
    const automationRule = await one<{ id: string; triggerEvent: string }>(
        db,
        `SELECT r."id", r."triggerEvent" FROM "AutomationRule" r JOIN "AutomationExecution" e ON e."ruleId" = r."id"
          WHERE r."tenantId" = $1 AND r."deletedAt" IS NULL GROUP BY r."id" ORDER BY count(*) DESC, r."id" LIMIT 1`,
        tenantId,
    );
    const commentAddress = await one<{ id: string; tokenHash: string; workItemId: string }>(
        db,
        `SELECT a."id", a."tokenHash", a."workItemId" FROM "EmailCommentAddress" a
           JOIN "WorkItem" w ON w."id" = a."workItemId" AND w."deletedAt" IS NULL
           JOIN "Project" p ON p."id" = w."projectId" AND p."deletedAt" IS NULL AND p."archivedAt" IS NULL
          WHERE a."tenantId" = $1 AND a."userId" = $2 AND a."expiresAt" > now()
          ORDER BY (SELECT count(*) FROM "InboundCommentEmail" r WHERE r."addressId" = a."id") DESC, a."id" LIMIT 1`,
        tenantId,
        heavy.id,
    );
    // Sub-phase 5.5a: the seed's imports (created before the run day; the perf suite's own are removed after it).
    const seededImport = (where: string) =>
        one<{ id: string; sourceWorkspaceId: string; ordinal: number | null }>(
            db,
            `SELECT i."id", i."sourceWorkspaceId", (i."cursorJson"->>'ordinal')::int AS "ordinal" FROM "WorkImport" i
              WHERE i."tenantId" = $1 AND i."createdAt" < now() - interval '1 day' AND ${where} ORDER BY i."createdAt", i."id" LIMIT 1`,
            tenantId,
        );
    const recentImport = await seededImport(`i."status" = 'COMPLETED' AND i."stagedPurgedAt" IS NULL`);
    const stoppedImport = await seededImport(`i."status" = 'STOPPED'`);
    // A chunk's 100 rows from the middle of the recent import's file, and the comments recorded for them.
    const importItems = await db.$queryRawUnsafe<Array<{ sourceEntityId: string; sourceKey: string; islestoneId: string }>>(
        `SELECT "sourceEntityId", "sourceKey", "islestoneId" FROM "ImportedEntity"
          WHERE "tenantId" = $1 AND "firstImportId" = $2 AND "entityKind" = 'WORK_ITEM' ORDER BY "sourceEntityId" OFFSET 400 LIMIT 100`,
        tenantId,
        recentImport.id,
    );
    if (importItems.length !== 100) throw new Error(`perf: the recent import records ${importItems.length} of 100 items past its 400th`);
    const importComments = await db.$queryRawUnsafe<Array<{ sourceEntityId: string }>>(
        `SELECT "sourceEntityId" FROM "ImportedEntity" WHERE "tenantId" = $1 AND "firstImportId" = $2 AND "entityKind" = 'COMMENT'
            AND split_part("sourceEntityId", '#', 1) = ANY($3::text[]) ORDER BY "sourceEntityId"`,
        tenantId,
        recentImport.id,
        importItems.map((i) => i.sourceEntityId),
    );
    const importedChangeItem = await one<{ id: string }>(
        db,
        `SELECT c."workItemId" AS "id" FROM "ImportedChange" c
           JOIN "WorkItem" w ON w."id" = c."workItemId" AND w."deletedAt" IS NULL
           JOIN "Project" p ON p."id" = w."projectId" AND p."deletedAt" IS NULL AND p."archivedAt" IS NULL
          WHERE c."tenantId" = $1 GROUP BY c."workItemId" ORDER BY count(*) DESC, c."workItemId" LIMIT 1`,
        tenantId,
    );
    const lastMonday = await one<{ monday: string }>(db, `SELECT to_char(date_trunc('week', CURRENT_DATE) - interval '7 days', 'YYYY-MM-DD') AS "monday"`);
    const ctx = await resolveMemberContext({ tenantId, userId: heavy.id, job: 'perf' });
    if (!ctx) throw new Error('perf: the heavy member does not resolve');
    const owner = await one<{ userId: string }>(db, `SELECT "userId" FROM "TenantMembership" WHERE "tenantId" = $1 AND "role" = 'OWNER' AND "status" = 'ACTIVE' ORDER BY "userId" LIMIT 1`, tenantId);
    const approverCtx = await resolveMemberContext({ tenantId, userId: owner.userId, job: 'perf' });
    if (!approverCtx) throw new Error('perf: the workspace owner does not resolve');
    return {
        shape,
        tenantId,
        slug,
        ctx: { ...ctx, requestId: 'perf' },
        heavyUserId: heavy.id,
        projectId: project.id,
        bigProjectId: big.projectId,
        teamId: project.teamId,
        stateId: state.id,
        labelId: label.id,
        selectFieldId: field.id,
        optionId: option.id,
        currentCycleId: cycle.id,
        milestoneId: milestone.id,
        itemId: item.id,
        leafId: leaf.id,
        deletionId: deletion.deletionId,
        typeId: type.id,
        siblingItemId: sibling.id,
        timeItemId: timeItem.id,
        timeWeek: lastMonday.monday,
        approverCtx: { ...approverCtx, requestId: 'perf-approver' },
        pageParentId: pageParent.id,
        pageLeafId: pageLeaf.id,
        changedItemIds: changed.map((r) => r.id),
        mentionedItemId: mentioned.id,
        namedItemIds: named.map((r) => r.id),
        namingPageIds: naming.map((r) => r.id),
        commentedPageId: commented.id,
        attachmentItemId: attachmentItem.id,
        attachmentPageId: attachmentPage.id,
        checklistId: checklist.id,
        recordId: record.id,
        recordCheckId: recordResult.checkId,
        recordResultId: recordResult.id,
        evidenceResultId: evidence.checkResultId,
        evidenceFileId: evidence.storedFileId,
        recordItemId: recordItem.id,
        automationRuleId: automationRule.id,
        automationEvent: automationRule.triggerEvent,
        commentAddressId: commentAddress.id,
        commentAddressTokenHash: commentAddress.tokenHash,
        commentAddressItemId: commentAddress.workItemId,
        recentImportId: recentImport.id,
        stoppedImportId: stoppedImport.id,
        stoppedOrdinal: stoppedImport.ordinal ?? 0,
        importSourceWorkspaceId: recentImport.sourceWorkspaceId,
        importItemSourceIds: importItems.map((i) => i.sourceEntityId),
        importItemSourceKeys: importItems.map((i) => i.sourceKey),
        importCommentSourceIds: importComments.map((c) => c.sourceEntityId),
        importedChangeItemId: importedChangeItem.id,
    };
}
