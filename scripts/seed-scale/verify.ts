/**
 * Every seed is verified before anything is measured on it (Hardening H2a;
 * docs/porting/maps/H2.md part 1.1): a seeder that wrote the wrong thing
 * fails here, on a fresh seed and on a restored dump alike.
 *
 *   1. Row counts per workspace against the shape, and the bookkeeping that
 *      must agree with them: every project's sequence equals its highest
 *      number and its item count, one search vector per description and per
 *      live comment, a transition per item, and (4.1f) one page search
 *      vector per page body and live page comment, each in the envelope.
 *   2. `verifyAuditChain` for both workspaces: valid, and not empty.
 *   3. 100 random descriptions per workspace read through the application's
 *      decrypting client in the workspace's context: plaintext, never an
 *      envelope, and found by the real content search (`matchItems`) on a
 *      phrase of their own first sentence, which proves the ciphertext, the
 *      key and the vector agree.
 *   4. A two-tenant read through `runInTenantContext`: in the measured
 *      workspace's context the sibling's rows read as nothing, and the
 *      workspace's own read in full.
 */
import type { PrismaClient } from '@prisma/client';

import { visibleProjects } from '../../src/app-layer/policies/project-visibility';
import { PAGE_COMMENTS_MAX } from '../../src/app-layer/repositories/PageCommentRepository';
import { SearchVectorRepository } from '../../src/app-layer/repositories/SearchVectorRepository';
import type { RequestContext } from '../../src/app-layer/types';
import { resolveMemberContext } from '../../src/app-layer/context-system';
import { verifyAuditChain } from '../../src/lib/audit';
import { runInTenantContext } from '../../src/lib/db-context';
import { CANVAS_SCHEMA_REVISION } from '../../src/lib/canvas/schema';
import { commentTokenFor, commentTokenHash } from '../../src/lib/comment-email/token';
import { CsvMappingSchema } from '../../src/lib/import/csv-mapping';

import { seedAutomationCounts } from './automations';
import { prisma } from '../../src/lib/prisma';

import { COMMENT_EMAIL_SEED, SEED_REPLIES_LAST_DAY } from './comment-email';
import { IMPORT_SEED, importExpectations } from './imports';
import { PAGE_RATIOS } from './pages';
import { canvasCount, REFERENCE_RATIOS } from './references';
import { shapeItemCount, type Shape } from './shapes';

export interface WorkspaceReport {
    slug: string;
    tenantId: string;
    items: number;
    liveItems: number;
    comments: number;
    liveComments: number;
    describedItems: number;
    searchVectors: number;
    transitions: number;
    /** Sub-phase 3.6a: the back-dated record's rows, and completions in the last year. */
    transitionRows: number;
    yearCompletions: number;
    labels: number;
    relations: number;
    customFieldValues: number;
    watchers: number;
    /** Sub-phase 3.4b. */
    timeEntries: number;
    /** Sub-phase 3.4d. */
    approvedWeeks: number;
    /** Sub-phase 3.5b. */
    estimatedItems: number;
    capacityRows: number;
    timeOffDates: number;
    auditEntries: number;
    decryptedChecked: number;
    /** Sub-phase 4.1a: pages in every tree, and the live ones. */
    pages: number;
    livePages: number;
    /** Issue #137: canvases, page item references and page mentions. */
    canvases: number;
    pageItemMentions: number;
    pageMentions: number;
    /** Decision 525: the live comments on the first project's busiest live page. */
    busyPageComments: number;
    /** Sub-phase 5.1d: automation rules and executions. */
    automationRules: number;
    automationExecutions: number;
    /** Sub-phase 5.4d (decision 758): comment addresses and received replies. */
    commentAddresses: number;
    commentReplies: number;
    /** Sub-phase 5.5a (decision 776): the seeded imports, their imported entities, imported changes and staged rows. */
    imports: number;
    importedEntities: number;
    importedChanges: number;
    stagedRows: number;
}

export interface SeedReport {
    workspaces: WorkspaceReport[];
    databaseBytes: number;
}

class SeedCheckError extends Error {}

function check(ok: boolean, what: string): void {
    if (!ok) throw new SeedCheckError(`seed-scale verify: ${what}`);
}

const count = async (bulk: PrismaClient, sql: string, tenantId: string): Promise<number> => {
    const rows = await bulk.$queryRawUnsafe<Array<{ n: bigint }>>(sql, tenantId);
    return Number(rows[0]!.n);
};

async function ownerContext(tenantId: string): Promise<RequestContext> {
    const owner = await prisma.tenantMembership.findFirst({ where: { tenantId, role: 'OWNER' }, select: { userId: true } });
    check(owner !== null, `workspace ${tenantId} has no owner`);
    const ctx = await resolveMemberContext({ tenantId, userId: owner!.userId, job: 'seed-scale-verify' });
    check(ctx !== null, `the owner of ${tenantId} does not resolve`);
    return ctx!;
}

/** The first sentence of a description, as a quoted phrase for `websearch_to_tsquery`. */
export function phraseOf(text: string): string {
    const first = text.split('.')[0]!.trim();
    return `"${first.replace(/"/g, ' ')}"`;
}

async function verifyWorkspace(bulk: PrismaClient, shape: Shape, slug: string): Promise<WorkspaceReport> {
    const tenant = await prisma.tenant.findUnique({ where: { slug }, select: { id: true } });
    check(tenant !== null, `workspace ${slug} is missing`);
    const tenantId = tenant!.id;
    const q = (sql: string) => count(bulk, sql, tenantId);

    const items = await q(`SELECT count(*) AS n FROM "WorkItem" WHERE "tenantId" = $1`);
    const liveItems = await q(`SELECT count(*) AS n FROM "WorkItem" WHERE "tenantId" = $1 AND "deletedAt" IS NULL`);
    const describedItems = await q(`SELECT count(*) AS n FROM "WorkItem" WHERE "tenantId" = $1 AND "description" IS NOT NULL`);
    // An item's comments (a page's are counted with the pages, 4.1f).
    const comments = await q(`SELECT count(*) AS n FROM "Comment" WHERE "tenantId" = $1 AND "workItemId" IS NOT NULL`);
    const liveComments = await q(`SELECT count(*) AS n FROM "Comment" WHERE "tenantId" = $1 AND "workItemId" IS NOT NULL AND "deletedAt" IS NULL`);
    const searchVectors = await q(`SELECT count(*) AS n FROM "SearchVector" WHERE "tenantId" = $1`);
    const transitions = await q(`SELECT count(DISTINCT "workItemId") AS n FROM "WorkItemTransition" WHERE "tenantId" = $1`);
    const labels = await q(`SELECT count(*) AS n FROM "WorkItemLabel" WHERE "tenantId" = $1`);
    const relations = await q(`SELECT count(*) AS n FROM "WorkItemRelation" WHERE "tenantId" = $1`);
    const customFieldValues = await q(`SELECT count(*) AS n FROM "CustomFieldValue" WHERE "tenantId" = $1`);
    const watchers = await q(`SELECT count(*) AS n FROM "WorkItemWatcher" WHERE "tenantId" = $1`);
    const badEnvelopes = await q(
        `SELECT (SELECT count(*) FROM "WorkItem" WHERE "tenantId" = $1 AND "description" IS NOT NULL AND ("description" NOT LIKE 'v2:%' OR "descriptionJson" NOT LIKE 'v2:%'))
              + (SELECT count(*) FROM "Comment" WHERE "tenantId" = $1 AND ("body" NOT LIKE 'v2:%' OR "bodyJson" NOT LIKE 'v2:%')) AS n`,
    );
    // Sub-phase 4.1g: every text is stored as a document beside its projection, so the conversion has nothing to do.
    const unconverted = await q(
        `SELECT (SELECT count(*) FROM "WorkItem" WHERE "tenantId" = $1 AND "description" IS NOT NULL AND "descriptionJson" IS NULL)
              + (SELECT count(*) FROM "Comment" WHERE "tenantId" = $1 AND "bodyJson" IS NULL) AS n`,
    );
    const sequenceMismatches = await q(
        `SELECT count(*) AS n
           FROM "ProjectKeySequence" s
           LEFT JOIN LATERAL (SELECT max(w."number") AS "top", count(*) AS "items" FROM "WorkItem" w WHERE w."projectId" = s."projectId") w ON true
          WHERE s."tenantId" = $1 AND (s."lastValue" <> COALESCE(w."top", 0) OR s."lastValue" <> w."items")`,
    );
    // Sub-phase 3.4b: time entries, their envelopes, and a heavy member with a full week behind them.
    const timeEntries = await q(`SELECT count(*) AS n FROM "TimeEntry" WHERE "tenantId" = $1`);
    const timeBadEnvelopes = await q(`SELECT count(*) AS n FROM "TimeEntry" WHERE "tenantId" = $1 AND "description" IS NOT NULL AND "description" NOT LIKE 'v2:%'`);
    const overfullDays = await q(
        `SELECT count(*) AS n FROM (SELECT 1 FROM "TimeEntry" WHERE "tenantId" = $1 GROUP BY "userId", "workDate" HAVING sum("minutes") > 1440) d`,
    );
    // Sub-phase 3.6a: the back-dated record (history.ts). Every item's last row is its picture; each row's
    // fromStateCategory is its item's previous row's category; about six rows an item.
    const transitionRows = await q(`SELECT count(*) AS n FROM "WorkItemTransition" WHERE "tenantId" = $1`);
    const lastRowMismatches = await q(
        `SELECT count(*) AS n
           FROM "WorkItem" w
           LEFT JOIN LATERAL (
               SELECT t.* FROM "WorkItemTransition" t
                WHERE t."tenantId" = w."tenantId" AND t."workItemId" = w."id"
                ORDER BY t."at" DESC, t."id" DESC LIMIT 1) l ON true
          WHERE w."tenantId" = $1
            AND (l."id" IS NULL OR l."projectId" <> w."projectId" OR l."teamId" <> w."teamId" OR l."stateId" <> w."stateId"
                 OR l."stateCategory" <> w."stateCategory" OR l."cycleId" IS DISTINCT FROM w."cycleId"
                 OR l."milestoneId" IS DISTINCT FROM w."milestoneId" OR l."waitingOnUserId" IS DISTINCT FROM w."waitingOnUserId"
                 OR l."estimatePoints" IS DISTINCT FROM w."estimatePoints" OR l."estimateMinutes" IS DISTINCT FROM w."estimateMinutes"
                 OR l."deleted" <> (w."deletedAt" IS NOT NULL))`,
    );
    const chainMismatches = await q(
        `SELECT count(*) AS n FROM (
             SELECT "fromStateCategory", LAG("stateCategory") OVER (PARTITION BY "workItemId" ORDER BY "at", "id") AS "previous"
               FROM "WorkItemTransition" WHERE "tenantId" = $1) x
          WHERE x."fromStateCategory" IS DISTINCT FROM x."previous"`,
    );
    const yearCompletions = await q(
        `SELECT count(*) AS n FROM "WorkItemTransition"
          WHERE "tenantId" = $1 AND "stateCategory" = 'DONE' AND "fromStateCategory" IS DISTINCT FROM 'DONE' AND "at" >= now() - interval '365 days'`,
    );
    const reopens = await q(`SELECT count(*) AS n FROM "WorkItemTransition" WHERE "tenantId" = $1 AND "fromStateCategory" = 'DONE' AND "stateCategory" <> 'DONE'`);
    const liveDescribed = await q(`SELECT count(*) AS n FROM "WorkItem" WHERE "tenantId" = $1 AND "description" IS NOT NULL AND "deletedAt" IS NULL`);
    // Sub-phase 3.4d: the rates at three levels, approved weeks, and every stamp in an approved week.
    const rateLevels = await q(`SELECT count(DISTINCT "level") AS n FROM "BillableRate" WHERE "tenantId" = $1`);
    const approvedWeeks = await q(`SELECT count(*) AS n FROM "Timesheet" WHERE "tenantId" = $1 AND "status" = 'APPROVED'`);
    const stamped = await q(`SELECT count(*) AS n FROM "TimeEntry" WHERE "tenantId" = $1 AND "frozenRateMinor" IS NOT NULL`);
    const strayStamps = await q(
        `SELECT count(*) AS n FROM "TimeEntry" t
          WHERE t."tenantId" = $1 AND t."frozenRateMinor" IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM "Timesheet" s WHERE s."tenantId" = t."tenantId" AND s."userId" = t."userId" AND s."status" = 'APPROVED'
                              AND s."weekStart" = t."workDate" - (extract(isodow FROM t."workDate")::integer - 1))`,
    );
    const currencySet = await q(`SELECT count(*) AS n FROM "TenantTimeSettings" WHERE "tenantId" = $1 AND "currency" = 'EUR'`);
    // Sub-phase 3.5b: estimates in each team's unit only, capacity from Mondays, time off's type padded and encrypted.
    const hoursItems = await q(`SELECT count(*) AS n FROM "WorkItem" w JOIN "Team" t ON t."id" = w."teamId" WHERE w."tenantId" = $1 AND t."estimateUnit" = 'HOURS'`);
    const estimatedItems = await q(`SELECT count(*) AS n FROM "WorkItem" WHERE "tenantId" = $1 AND ("estimateMinutes" IS NOT NULL OR "estimatePoints" IS NOT NULL)`);
    const hoursEstimated = await q(`SELECT count(*) AS n FROM "WorkItem" w JOIN "Team" t ON t."id" = w."teamId" WHERE w."tenantId" = $1 AND t."estimateUnit" = 'HOURS' AND w."estimateMinutes" IS NOT NULL`);
    const wrongUnit = await q(
        `SELECT count(*) AS n FROM "WorkItem" w JOIN "Team" t ON t."id" = w."teamId"
          WHERE w."tenantId" = $1 AND ((w."estimateMinutes" IS NOT NULL AND t."estimateUnit" IS DISTINCT FROM 'HOURS')
                                    OR (w."estimatePoints" IS NOT NULL AND t."estimateUnit" IS DISTINCT FROM 'POINTS'))`,
    );
    const capacityRows = await q(`SELECT count(*) AS n FROM "MemberCapacity" WHERE "tenantId" = $1`);
    const timeOffDates = await q(`SELECT count(*) AS n FROM "TimeOff" WHERE "tenantId" = $1`);
    const timeOffShapes = await q(`SELECT count(DISTINCT length("type")) AS n FROM "TimeOff" WHERE "tenantId" = $1`);
    const timeOffPlain = await q(`SELECT count(*) AS n FROM "TimeOff" WHERE "tenantId" = $1 AND "type" NOT LIKE 'v2:%'`);
    // Sub-phase 4.1a: every tree's pages, each with its content row, every parent in its own tree and live under a live page.
    const pages = await q(`SELECT count(*) AS n FROM "Page" WHERE "tenantId" = $1`);
    const livePages = await q(`SELECT count(*) AS n FROM "Page" WHERE "tenantId" = $1 AND "deletedAt" IS NULL`);
    const pageContents = await q(`SELECT count(*) AS n FROM "PageContent" WHERE "tenantId" = $1`);
    // Sub-phase 4.1f: one search vector per stored body and per live page comment, every text in the envelope.
    const storedBodies = await q(`SELECT count(*) AS n FROM "PageContent" WHERE "tenantId" = $1 AND "plainText" IS NOT NULL`);
    const livePageComments = await q(`SELECT count(*) AS n FROM "Comment" WHERE "tenantId" = $1 AND "pageId" IS NOT NULL AND "deletedAt" IS NULL`);
    const pageSearchVectors = await q(`SELECT count(*) AS n FROM "PageSearchVector" WHERE "tenantId" = $1`);
    const pageBadEnvelopes = await q(
        `SELECT (SELECT count(*) FROM "PageContent" WHERE "tenantId" = $1 AND "plainText" IS NOT NULL AND "plainText" NOT LIKE 'v2:%')
              + (SELECT count(*) FROM "Comment" WHERE "tenantId" = $1 AND "pageId" IS NOT NULL AND ("body" NOT LIKE 'v2:%' OR "bodyJson" NOT LIKE 'v2:%')) AS n`,
    );
    // Issue #137 (decisions 447 and 512): text pages' references and mentions, and the canvases with their item shapes.
    const canvases = await q(`SELECT count(*) AS n FROM "Page" WHERE "tenantId" = $1 AND "kind" = 'CANVAS'`);
    const storedCanvases = await q(
        `SELECT count(*) AS n FROM "PageContent" c JOIN "Page" p ON p."id" = c."pageId"
          WHERE c."tenantId" = $1 AND p."kind" = 'CANVAS' AND c."state" LIKE 'v2:%' AND c."contentJson" LIKE 'v2:%' AND c."plainText" LIKE 'v2:%' AND c."schemaRevision" = ${CANVAS_SCHEMA_REVISION}`,
    );
    const canvasItemRefs = await q(
        `SELECT count(*) AS n FROM "PageItemMention" m JOIN "Page" p ON p."id" = m."pageId" WHERE m."tenantId" = $1 AND p."kind" = 'CANVAS'`,
    );
    const pageItemMentions = await q(`SELECT count(*) AS n FROM "PageItemMention" WHERE "tenantId" = $1`);
    const pageMentions = await q(`SELECT count(*) AS n FROM "Mention" WHERE "tenantId" = $1 AND "pageId" IS NOT NULL`);
    const hottest = await q(`SELECT coalesce(max(n), 0) AS n FROM (SELECT count(*) AS n FROM "PageItemMention" WHERE "tenantId" = $1 GROUP BY "workItemId") x`);
    // Decision 525: one live page carries more live comments than the comments read returns.
    const busyPageComments = await q(
        `SELECT coalesce(max(n), 0) AS n FROM (SELECT count(*) AS n FROM "Comment" c JOIN "Page" p ON p."id" = c."pageId" AND p."deletedAt" IS NULL
          WHERE c."tenantId" = $1 AND c."deletedAt" IS NULL GROUP BY c."pageId") x`,
    );
    // Sub-phase 5.1d: the automation rules and their execution log.
    const automationRules = await q(`SELECT count(*) AS n FROM "AutomationRule" WHERE "tenantId" = $1`);
    const automationExecutions = await q(`SELECT count(*) AS n FROM "AutomationExecution" WHERE "tenantId" = $1`);
    const recurringOn = await q(`SELECT count(*) AS n FROM "AutomationRule" WHERE "tenantId" = $1 AND "triggerEvent" = 'RULE_SCHEDULE_FIRED' AND "status" = 'ENABLED' AND "deletedAt" IS NULL`);
    const pageStrays = await q(
        `SELECT count(*) AS n FROM "Page" c JOIN "Page" p ON p."id" = c."parentId"
          WHERE c."tenantId" = $1 AND (p."projectId" IS DISTINCT FROM c."projectId" OR (c."deletedAt" IS NULL AND p."deletedAt" IS NOT NULL))`,
    );

    // Sub-phase 5.4d (decision 758): ten addresses on each addressed item, each a member who may comment, three
    // replies an item, the last day below the workspace's throttle, and the stored hashes the app's own tokens'.
    const commentAddresses = await q(`SELECT count(*) AS n FROM "EmailCommentAddress" WHERE "tenantId" = $1`);
    const addressedItems = await q(`SELECT count(DISTINCT "workItemId") AS n FROM "EmailCommentAddress" WHERE "tenantId" = $1`);
    const addressesPerItem = await q(`SELECT coalesce(max(n), 0) - coalesce(min(n), 0) AS n FROM (SELECT count(*) AS n FROM "EmailCommentAddress" WHERE "tenantId" = $1 GROUP BY "workItemId") x`);
    const addressNonWriters = await q(
        `SELECT count(*) AS n FROM "EmailCommentAddress" a JOIN "TenantMembership" m ON m."tenantId" = a."tenantId" AND m."userId" = a."userId"
          WHERE a."tenantId" = $1 AND m."role" NOT IN ('OWNER', 'ADMIN', 'MEMBER')`,
    );
    const expiredAddresses = await q(`SELECT count(*) AS n FROM "EmailCommentAddress" WHERE "tenantId" = $1 AND "expiresAt" <= now()`);
    const commentReplies = await q(`SELECT count(*) AS n FROM "InboundCommentEmail" WHERE "tenantId" = $1`);
    const repliesLastDay = await q(`SELECT count(*) AS n FROM "InboundCommentEmail" WHERE "tenantId" = $1 AND "receivedAt" >= now() - interval '1 day'`);
    const purgeableReplies = await q(`SELECT count(*) AS n FROM "InboundCommentEmail" WHERE "tenantId" = $1 AND "status" <> 'PENDING' AND "receivedAt" < now() - interval '30 days'`);
    const pendingReplies = await q(`SELECT count(*) AS n FROM "InboundCommentEmail" WHERE "tenantId" = $1 AND "status" = 'PENDING'`);
    const sampledAddresses = await bulk.$queryRawUnsafe<Array<{ id: string; tokenHash: string }>>(
        `SELECT "id", "tokenHash" FROM "EmailCommentAddress" WHERE "tenantId" = $1 ORDER BY md5("id") LIMIT 100`,
        tenantId,
    );
    const wrongTokens = sampledAddresses.filter((a) => commentTokenHash(commentTokenFor(a.id)) !== a.tokenHash).length;

    // Sub-phase 5.5a (decision 776): the seeded imports (created before the run day; the perf suite's own imports are
    // removed after it), every record naming a row of the workspace, each held staged copy whole, the stopped one's
    // written rows exactly its cursor, and every encrypted column in the envelope.
    const SEEDED = `"tenantId" = $1 AND "createdAt" < now() - interval '1 day'`;
    const seededImports = await q(`SELECT count(*) AS n FROM "WorkImport" WHERE ${SEEDED}`);
    const completedImports = await q(`SELECT count(*) AS n FROM "WorkImport" WHERE ${SEEDED} AND "status" = 'COMPLETED'`);
    const stoppedImports = await q(`SELECT count(*) AS n FROM "WorkImport" WHERE ${SEEDED} AND "status" = 'STOPPED'`);
    const againImports = await q(`SELECT count(*) AS n FROM "WorkImport" WHERE ${SEEDED} AND "previousImportId" IS NOT NULL`);
    const importedEntities = await q(`SELECT count(*) AS n FROM "ImportedEntity" WHERE "tenantId" = $1`);
    const importedItems = await q(`SELECT count(*) AS n FROM "ImportedEntity" WHERE "tenantId" = $1 AND "entityKind" = 'WORK_ITEM'`);
    const touchedAgain = await q(`SELECT count(*) AS n FROM "ImportedEntity" WHERE "tenantId" = $1 AND "lastImportId" <> "firstImportId"`);
    const strayEntities = await q(
        `SELECT count(*) AS n FROM "ImportedEntity" e WHERE e."tenantId" = $1 AND (
            (e."entityKind" = 'WORK_ITEM' AND NOT EXISTS (SELECT 1 FROM "WorkItem" w WHERE w."id" = e."islestoneId" AND w."tenantId" = e."tenantId"))
         OR (e."entityKind" = 'COMMENT' AND NOT EXISTS (SELECT 1 FROM "Comment" c WHERE c."id" = e."islestoneId" AND c."tenantId" = e."tenantId"))
         OR (e."entityKind" = 'PROJECT' AND NOT EXISTS (SELECT 1 FROM "Project" p WHERE p."id" = e."islestoneId" AND p."tenantId" = e."tenantId"))
         OR NOT EXISTS (SELECT 1 FROM "WorkImport" i WHERE i."id" = e."firstImportId" AND i."tenantId" = e."tenantId"))`,
    );
    const importedChanges = await q(`SELECT count(*) AS n FROM "ImportedChange" WHERE "tenantId" = $1`);
    const stagedRows = await q(`SELECT count(*) AS n FROM "ImportStagedEntity" WHERE "tenantId" = $1`);
    const stagedMismatches = await q(
        `SELECT count(*) AS n FROM "WorkImport" i WHERE i."tenantId" = $1 AND i."createdAt" < now() - interval '1 day'
            AND (SELECT count(*) FROM "ImportStagedEntity" s WHERE s."workImportId" = i."id") <> CASE WHEN i."stagedPurgedAt" IS NULL THEN i."stagedCount" ELSE 0 END`,
    );
    const cursorMismatches = await q(
        `SELECT count(*) AS n FROM "WorkImport" i WHERE i."tenantId" = $1 AND i."status" = 'STOPPED' AND i."createdAt" < now() - interval '1 day'
            AND (SELECT count(*) FROM "ImportStagedEntity" s WHERE s."workImportId" = i."id" AND s."outcome" IS NOT NULL) <> (i."cursorJson"->>'ordinal')::int`,
    );
    const plannedRefusals = await q(`SELECT count(*) AS n FROM "ImportStagedEntity" WHERE "tenantId" = $1 AND "outcome" IS NULL AND "outcomeCode" IS NOT NULL`);
    const importBadEnvelopes = await q(
        `SELECT (SELECT count(*) FROM "WorkImport" WHERE "tenantId" = $1 AND ("scopeEncrypted" NOT LIKE 'v2:%' OR "mappingEncrypted" NOT LIKE 'v2:%'))
              + (SELECT count(*) FROM "ImportStagedEntity" WHERE "tenantId" = $1 AND "payloadEncrypted" NOT LIKE 'v2:%')
              + (SELECT count(*) FROM "ImportedChange" WHERE "tenantId" = $1 AND "changeEncrypted" NOT LIKE 'v2:%')
              + (SELECT count(*) FROM "ImportPersonMatch" WHERE "tenantId" = $1 AND "displayNameEncrypted" NOT LIKE 'v2:%') AS n`,
    );

    check(items === shapeItemCount(shape), `${slug} holds ${items} items, the shape ${shapeItemCount(shape)}`);
    check(liveItems > items * 0.95 && liveItems < items, `${slug}: ${liveItems} of ${items} items live (about 1 % are deleted)`);
    check(comments > items * 2 && comments < items * 4, `${slug}: ${comments} comments for ${items} items (about three each)`);
    check(searchVectors === describedItems + liveComments, `${slug}: ${searchVectors} search vectors for ${describedItems} descriptions and ${liveComments} live comments`);
    check(transitions === items, `${slug}: ${transitions} items with a transition of ${items}`);
    check(lastRowMismatches === 0, `${slug}: ${lastRowMismatches} items whose last transition is not their picture`);
    check(chainMismatches === 0, `${slug}: ${chainMismatches} transitions whose fromStateCategory is not the previous row's category`);
    check(transitionRows > items * 3 && transitionRows < items * 9, `${slug}: ${transitionRows} transitions for ${items} items (about six each)`);
    check(yearCompletions > items * 0.3, `${slug}: ${yearCompletions} completions in the last year for ${items} items`);
    check(reopens > 0, `${slug}: no reopened item in the record`);
    check(badEnvelopes === 0, `${slug}: ${badEnvelopes} descriptions or comments not in the workspace key's envelope`);
    check(unconverted === 0, `${slug}: ${unconverted} descriptions or comments stored without their document`);
    check(sequenceMismatches === 0, `${slug}: ${sequenceMismatches} key sequences disagree with their items`);
    check(timeEntries > liveItems * 2 && timeEntries < liveItems * 4 + 600, `${slug}: ${timeEntries} time entries for ${liveItems} live items (about three each, and the heavy member's weeks)`);
    check(timeBadEnvelopes === 0, `${slug}: ${timeBadEnvelopes} time entry descriptions not in the workspace key's envelope`);
    check(overfullDays === 0, `${slug}: ${overfullDays} person-days hold more than 24 hours`);
    check(currencySet === 1, `${slug}: the workspace's currency is not EUR`);
    check(rateLevels === 3, `${slug}: rates at ${rateLevels} levels, not the three`);
    check(approvedWeeks > 20, `${slug}: ${approvedWeeks} approved weeks`);
    check(stamped > 0, `${slug}: no entry of an approved week carries a frozen rate`);
    check(strayStamps === 0, `${slug}: ${strayStamps} frozen rates outside an approved week`);
    check(hoursEstimated > hoursItems * 0.5 && hoursEstimated < hoursItems * 0.7, `${slug}: ${hoursEstimated} of ${hoursItems} hours-team items estimated (about 60 %)`);
    check(wrongUnit === 0, `${slug}: ${wrongUnit} items hold an estimate outside their team's unit`);
    check(capacityRows > 0 && timeOffDates > 0, `${slug}: ${capacityRows} capacity rows and ${timeOffDates} dates of time off`);
    check(livePages > items * 0.1 && livePages < pages, `${slug}: ${livePages} of ${pages} pages live (about one per ten items, a few deleted)`);
    check(pageContents === pages && pageStrays === 0, `${slug}: ${pageContents} content rows for ${pages} pages, ${pageStrays} pages outside their parent's tree or live under a deleted page`);
    check(storedBodies === pages && livePageComments > 0, `${slug}: ${storedBodies} page bodies for ${pages} pages, ${livePageComments} live page comments`);
    check(pageSearchVectors === storedBodies + livePageComments, `${slug}: ${pageSearchVectors} page search vectors for ${storedBodies} bodies and ${livePageComments} live page comments`);
    check(pageBadEnvelopes === 0, `${slug}: ${pageBadEnvelopes} page bodies or page comments not in the workspace key's envelope`);
    check(canvases === canvasCount(items) && storedCanvases === canvases, `${slug}: ${canvases} canvases (${canvasCount(items)} expected), ${storedCanvases} stored with their state and projections`);
    check(
        canvasItemRefs === canvases * REFERENCE_RATIOS.canvasItemShapes && hottest >= canvases,
        `${slug}: ${canvasItemRefs} canvas item references for ${canvases} canvases of ${REFERENCE_RATIOS.canvasItemShapes} item shapes, the most named item on ${hottest}`,
    );
    check(pageItemMentions > canvasItemRefs + livePages * 0.3 && pageMentions > livePages * 0.05, `${slug}: ${pageItemMentions} page item references and ${pageMentions} page mentions for ${livePages} live pages`);
    check(
        busyPageComments >= PAGE_RATIOS.busyPageComments && busyPageComments > PAGE_COMMENTS_MAX,
        `${slug}: the busiest page holds ${busyPageComments} live comments (at least ${PAGE_RATIOS.busyPageComments} expected, past the read's ${PAGE_COMMENTS_MAX})`,
    );
    const automationExpected = seedAutomationCounts(items);
    check(
        automationRules === automationExpected.rules && automationExecutions === automationExpected.executions,
        `${slug}: ${automationRules} automation rules and ${automationExecutions} executions (${automationExpected.rules} and ${automationExpected.executions} expected)`,
    );
    check(recurringOn > 0 && recurringOn <= 50, `${slug}: ${recurringOn} recurring rules on (some, and at most 50)`);
    check(
        addressedItems > liveItems * 0.95 && addressedItems <= items && addressesPerItem === 0 && commentAddresses >= addressedItems * Math.min(COMMENT_EMAIL_SEED.addressesPerItem, 5),
        `${slug}: ${commentAddresses} comment addresses on ${addressedItems} items of ${liveItems} live (an equal number on each, the spread ${addressesPerItem})`,
    );
    check(addressNonWriters === 0 && expiredAddresses > 0 && expiredAddresses < commentAddresses, `${slug}: ${addressNonWriters} addresses for members who may not comment, ${expiredAddresses} of ${commentAddresses} expired`);
    check(wrongTokens === 0 && sampledAddresses.length === Math.min(100, commentAddresses), `${slug}: ${wrongTokens} of ${sampledAddresses.length} sampled addresses do not hash their own token (the seed's key is not this run's)`);
    check(
        commentReplies > addressedItems * COMMENT_EMAIL_SEED.repliesPerItem * 0.9 && commentReplies < addressedItems * COMMENT_EMAIL_SEED.repliesPerItem * 1.1,
        `${slug}: ${commentReplies} received replies for ${addressedItems} addressed items (about ${COMMENT_EMAIL_SEED.repliesPerItem} each)`,
    );
    check(repliesLastDay <= SEED_REPLIES_LAST_DAY && purgeableReplies > 0 && pendingReplies > 0, `${slug}: ${repliesLastDay} replies in the last day (at most ${SEED_REPLIES_LAST_DAY}), ${purgeableReplies} past the purge, ${pendingReplies} pending`);
    const importsExpected = importExpectations();
    check(
        seededImports === importsExpected.imports && completedImports === importsExpected.completed && stoppedImports === importsExpected.stopped && againImports === 1,
        `${slug}: ${seededImports} seeded imports, ${completedImports} completed, ${stoppedImports} stopped, ${againImports} imported again (${importsExpected.imports}, ${importsExpected.completed}, ${importsExpected.stopped} and 1 expected)`,
    );
    check(strayEntities === 0 && importedItems > 0 && touchedAgain >= importedItems / 4, `${slug}: ${strayEntities} imported entities naming no row of the workspace, ${importedItems} items, ${touchedAgain} last written by a later import`);
    check(
        importedChanges > importedItems * 0.5 * IMPORT_SEED.changesPerItem && importedChanges < importedItems * 2 * IMPORT_SEED.changesPerItem,
        `${slug}: ${importedChanges} imported changes for ${importedItems} imported items (about ${IMPORT_SEED.changesPerItem} on each completed import's)`,
    );
    check(stagedRows > 0 && stagedMismatches === 0 && cursorMismatches === 0 && plannedRefusals > 0, `${slug}: ${stagedRows} staged rows, ${stagedMismatches} imports whose staged copy is not whole, ${cursorMismatches} stopped imports whose written rows are not their cursor, ${plannedRefusals} planned refusals`);
    check(importBadEnvelopes === 0, `${slug}: ${importBadEnvelopes} import scopes, mappings, staged rows, imported changes or people not in the workspace key's envelope`);
    check(timeOffShapes === 1 && timeOffPlain === 0, `${slug}: time off's types are not one padded ciphertext length (${timeOffShapes} lengths, ${timeOffPlain} not in the envelope)`);

    const chain = await verifyAuditChain(tenantId);
    check(chain.valid, `${slug}: the audit chain is broken at ${chain.firstBreakAt ?? '?'}`);
    check(chain.totalEntries > 0, `${slug}: the audit chain is empty`);

    // Decrypt and find 100 random descriptions through the application's own client.
    const ctx = await ownerContext(tenantId);
    const sampled = await bulk.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT "id" FROM "WorkItem" WHERE "tenantId" = $1 AND "description" IS NOT NULL AND "deletedAt" IS NULL ORDER BY md5("id") LIMIT 100`,
        tenantId,
    );
    check(sampled.length === Math.min(100, liveDescribed), `${slug}: sampled ${sampled.length} of ${liveDescribed} live descriptions`);
    let decryptedChecked = 0;
    await runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const rows = await db.workItem.findMany({ where: { tenantId, id: { in: sampled.map((s) => s.id) } }, take: 100, select: { id: true, description: true } });
        check(rows.length === sampled.length, `${slug}: read ${rows.length} of ${sampled.length} sampled items in context`);
        for (const row of rows) {
            const text = row.description ?? '';
            check(text.length > 0 && !/^v[12]:/.test(text), `${slug}: item ${row.id} did not decrypt`);
            // guardrail-allow: n+1 — the verification's 100 bounded searches, one per sampled description.
            const hits = await SearchVectorRepository.matchItems(db, ctx, v, phraseOf(text), 1000);
            check(hits.matches.some((h) => h.workItemId === row.id), `${slug}: item ${row.id} is not found by its own description`);
            decryptedChecked++;
        }
        // Sub-phase 5.5a: each seeded import's scope and mapping, and an imported change, decrypt to what their readers parse.
        const seeded = await db.workImport.findMany({ where: { tenantId, createdAt: { lt: new Date(Date.now() - 86_400_000) } }, take: 10, select: { id: true, scopeEncrypted: true, mappingEncrypted: true } });
        for (const imp of seeded) {
            const scope = JSON.parse(imp.scopeEncrypted) as { kind?: string };
            check(scope.kind === 'csv' && CsvMappingSchema.safeParse(JSON.parse(imp.mappingEncrypted ?? 'null')).success, `${slug}: import ${imp.id}'s scope or mapping does not parse`);
        }
        const change = await db.importedChange.findFirst({ where: { tenantId }, select: { changeEncrypted: true } });
        check(change !== null && typeof (JSON.parse(change.changeEncrypted) as { field?: unknown }).field === 'string', `${slug}: an imported change does not decrypt to a change`);
    }, { timeout: 120_000 });

    return {
        slug,
        tenantId,
        items,
        liveItems,
        comments,
        liveComments,
        describedItems,
        searchVectors,
        transitions,
        transitionRows,
        yearCompletions,
        labels,
        relations,
        customFieldValues,
        watchers,
        timeEntries,
        approvedWeeks,
        estimatedItems,
        capacityRows,
        timeOffDates,
        auditEntries: chain.totalEntries,
        decryptedChecked,
        pages,
        livePages,
        canvases,
        pageItemMentions,
        pageMentions,
        busyPageComments,
        automationRules,
        automationExecutions,
        commentAddresses,
        commentReplies,
        imports: seededImports,
        importedEntities,
        importedChanges,
        stagedRows,
    };
}

/** The two-tenant read: in A's context B reads as nothing, and A reads in full. */
async function verifyIsolation(a: WorkspaceReport, b: WorkspaceReport): Promise<void> {
    const ctx = await ownerContext(a.tenantId);
    const other = await prisma.workItem.findFirst({ where: { tenantId: b.tenantId }, select: { id: true } });
    check(other !== null, `${b.slug} has no item to probe`);
    await runInTenantContext(ctx, async (db) => {
        // No tenant filter on purpose: row-level security alone must hold the line.
        const all = await db.workItem.count();
        const foreign = await db.workItem.findFirst({ where: { id: other!.id }, select: { id: true } });
        const foreignComments = await db.comment.count({ where: { tenantId: b.tenantId } });
        check(all === a.items, `in ${a.slug}'s context ${all} items read, ${a.items} expected`);
        check(foreign === null && foreignComments === 0, `${a.slug}'s context reads ${b.slug}'s rows`);
    });
}

export async function verifySeed(bulk: PrismaClient, shape: Shape, slugs: readonly [string, string]): Promise<SeedReport> {
    const a = await verifyWorkspace(bulk, shape, slugs[0]);
    const b = await verifyWorkspace(bulk, shape, slugs[1]);
    await verifyIsolation(a, b);
    await verifyIsolation(b, a);
    const size = await bulk.$queryRaw<Array<{ n: bigint }>>`SELECT pg_database_size(current_database()) AS n`;
    return { workspaces: [a, b], databaseBytes: Number(size[0]!.n) };
}
