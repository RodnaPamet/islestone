/**
 * Statements per request on the seeded database (Hardening H2a;
 * docs/porting/maps/H2.md part 1.3; owner decision 168: deterministic,
 * blocking on every pull request).
 *
 * The runtime twin of the lexical "no query in a loop" guard
 * (`query-shape-guardrails.test.ts`, D1): each scenario drives its real route
 * handler, as the heavy member, through PgBouncer as production does, N
 * times, and `pg_stat_statements` (preloaded by `scripts/ci-postgres.sh
 * --pg-stat-statements`; top-level statements, utility statements such as
 * BEGIN and SET not counted) says how many statements the database ran. Two
 * checks: the count per request stays within the scenario's budget, and a
 * list's count does not grow with its page size (a read per row would).
 *
 * `getTenantCtx` is replaced by the heavy member's context (the session and
 * the edge are 1.4's, tested there); everything below it is real. The create
 * scenario writes items into the seeded workspace, so run it after the seed
 * is verified and dumped (the Performance job's order).
 */
import * as fs from 'node:fs';

import { NextRequest } from 'next/server';
import type { PrismaClient } from '@prisma/client';

import { __awaitAuditFlushesInFlight, flushAllAuditStreams, streamAuditEvent } from '@/app-layer/events/audit-stream';
import type { RequestContext } from '@/app-layer/types';
import { createProject } from '@/app-layer/usecases/project';
import { generateApiKey } from '@/lib/auth/api-key-auth';

const getTenantCtxMock = jest.fn<Promise<RequestContext>, [unknown, unknown]>();
jest.mock('@/app-layer/context', () => ({
    getTenantCtx: (params: unknown, req: unknown) => getTenantCtxMock(params, req),
}));

import { prisma } from '@/lib/prisma';
import { clearTenantPreviousDekCache, getTenantDek, getTenantPreviousDek } from '@/lib/security/tenant-key-manager';

import { directClient, loadPerfWorld, perfShape, type PerfWorld } from './perf-world';

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

const ROUTES = 'src/app/api/t/[tenantSlug]';
/** Repetitions per scenario: the budget is the mean, which must be a whole number of statements. */
const RUNS = 5;

/** The version the next result write names (4.5b's write scenario). */
let resultVersion = 1;

interface Scenario {
    name: string;
    file: string;
    method: 'GET' | 'POST' | 'PUT';
    path: (w: PerfWorld, run: number) => string;
    params?: (w: PerfWorld, run: number) => Record<string, string>;
    body?: (w: PerfWorld, run: number) => unknown;
    /** Request headers (a layout write's `If-Match`, 3.6d). */
    headers?: (w: PerfWorld, run: number) => Record<string, string>;
    /** Who calls: the heavy member (the default), or the workspace's owner, who approves weeks (3.4c). */
    as?: 'approver';
    /** Rows a write needs, written on the direct connection before the scenario is warmed (never measured). */
    setup?: (direct: PrismaClient, w: PerfWorld) => Promise<void>;
    /** Rows the scenario wrote that the suites after it must not read, removed on the direct connection once it is counted, pass or fail. */
    teardown?: (direct: PrismaClient, w: PerfWorld) => Promise<void>;
    /** The most statements one request may run (docs/performance.md, "Statements per request"). */
    budget: number;
    /** What the answer must hold, so the scenario measures the path it names (read once more, never counted). */
    answers?: (body: string) => boolean;
}

/**
 * The budgets are the counts measured on the 10k seed when H2a landed, every
 * statement once per request (none per row). The map's proposals (list 8,
 * board 8, search 10, detail 12, My Work 8, create 25) were met by all but
 * two: the detail reads its thirteen relations one statement each (14), and a
 * create appends three hash-chained audit entries at three statements each
 * (32). docs/performance.md, "Statements per request", lists them. A budget
 * only ever goes down.
 */
/** The 42 days around today, as the calendar view first asks for them. */
function monthGrid(): string {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    return `from=${day(-14)}&to=${day(27)}`;
}

/** The Analytics page's default window (3.6a): the twelve weeks ending today. */
function analyticsWindow(): string {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    return `from=${day(-83)}&to=${day(0)}`;
}

/** The Monday `n` weeks after `from` (a Monday), date-only. */
function mondayAfter(from: string, n: number): string {
    return new Date(Date.parse(`${from}T00:00:00Z`) + n * 7 * 86_400_000).toISOString().slice(0, 10);
}

/** Time totals' quarter ending with the Sunday of the week starting `monday` (3.4d). */
function quarterQuery(monday: string): string {
    const to = Date.parse(`${monday}T00:00:00Z`) + 6 * 86_400_000;
    const key = (t: number) => new Date(t).toISOString().slice(0, 10);
    return `from=${key(to - 90 * 86_400_000)}&to=${key(to)}`;
}

/** The export's month ending with the Sunday of the week starting `monday` (3.4d). */
function monthQuery(monday: string): string {
    const to = Date.parse(`${monday}T00:00:00Z`) + 6 * 86_400_000;
    const key = (t: number) => new Date(t).toISOString().slice(0, 10);
    return `from=${key(to - 29 * 86_400_000)}&to=${key(to)}`;
}

/**
 * Owner decision 552 (issue #166): at 100k the workspace's calendar month (about 6,900 items against
 * `CALENDAR_ITEM_LIMIT`, 2,000) and the workspace's time waiting (more than the 20,000 items it follows) are past
 * their reads' limits and answer the designed 422, so at that shape each of the two "workspace" scenarios reads
 * one project's filter and gets a real answer under its limit; the 10k shape keeps the workspace-wide read. The
 * project is the one the scenario's sibling does not read: the calendar takes the largest project (its "one
 * project" sibling reads project AA), time waiting project AA (its "a project" sibling reads the largest).
 */
const AT_100K = perfShape() === '100k';

/** Weeks of this process's timesheet scenarios start here, so a run against the same database never meets an earlier run's week. */
const WEEK_OFFSET = Date.now() % 400;

/** Timesheets (3.4c): approval on in the seeded workspace. */
async function approvalOn(direct: PrismaClient, w: PerfWorld): Promise<void> {
    await direct.$executeRawUnsafe(
        `INSERT INTO "TenantTimeSettings" ("tenantId", "approvalRequired", "updatedAt") VALUES ($1, true, now())
         ON CONFLICT ("tenantId") DO UPDATE SET "approvalRequired" = true`,
        w.tenantId,
    );
}

/** One submitted week of the heavy member per run (and the warm-up), for the approver to decide; their ids by run. */
const submittedSheets = new Map<number, string>();

/** The heavy member's API key (5.2a): made on the direct connection, its secret kept for the scenario's header. */
const PERF_API_KEY = generateApiKey();
const PERF_API_KEY_ID = 'perf-api-key-5-2a';

async function heavyMemberApiKey(direct: PrismaClient, w: PerfWorld): Promise<void> {
    await direct.$executeRawUnsafe(
        `INSERT INTO "TenantApiKey" ("id", "tenantId", "userId", "createdByUserId", "name", "keyPrefix", "keyHash", "scopes", "limitedToProjects", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $3, 'Perf', $4, $5, ARRAY['work_items:read'], false, now(), now())
         ON CONFLICT ("id") DO NOTHING`,
        PERF_API_KEY_ID,
        w.tenantId,
        w.heavyUserId,
        PERF_API_KEY.keyPrefix,
        PERF_API_KEY.keyHash,
    );
}

async function removeHeavyMemberApiKey(direct: PrismaClient): Promise<void> {
    await direct.$executeRawUnsafe(`DELETE FROM "TenantApiKey" WHERE "id" = $1`, PERF_API_KEY_ID);
}
async function heavyMemberSubmittedWeeks(direct: PrismaClient, w: PerfWorld): Promise<void> {
    await approvalOn(direct, w);
    // Written once: the waiting weeks' read lists them, the approval decides them.
    if (submittedSheets.size > 0) return;
    for (let run = -1; run < RUNS; run++) {
        const id = `perf-sheet-${WEEK_OFFSET}-${run + 1}`;
        // guardrail-allow: n+1 — fixture rows written once before the scenario, never measured.
        await direct.$executeRawUnsafe(
            `INSERT INTO "Timesheet" ("id", "tenantId", "userId", "weekStart", "status", "submittedAt", "updatedAt")
             VALUES ($1, $2, $3, $4::date, 'SUBMITTED', now(), now())`,
            id,
            w.tenantId,
            w.heavyUserId,
            mondayAfter('2002-01-07', run + 1 + WEEK_OFFSET),
        );
        submittedSheets.set(run, id);
    }
}

/** The Monday of next week (3.5b): a workload cell's week, never before the current week in the workspace's zone. */
function nextMonday(): string {
    const now = new Date();
    const back = (now.getUTCDay() + 6) % 7;
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - back + 7)).toISOString().slice(0, 10);
}

/**
 * The week after next made over capacity for the heavy member (3.5c): a capacity row of 0 hours from that Monday and
 * the row in force before it again from the Monday after, written once (never measured), so the cell of that week
 * works out its ways to rebalance.
 */
const weekAfterNext = () => new Date(Date.parse(`${nextMonday()}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
async function heavyMemberOverWeek(direct: PrismaClient, w: PerfWorld): Promise<void> {
    const monday = weekAfterNext();
    const after = new Date(Date.parse(`${monday}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
    const inForce = await direct.$queryRawUnsafe<Array<{ weeklyMinutes: number; calendarTeamId: string | null }>>(
        `SELECT c."weeklyMinutes", c."calendarTeamId" FROM "MemberCapacity" c WHERE c."tenantId" = $1 AND c."userId" = $2 AND c."effectiveFrom" < $3::date ORDER BY c."effectiveFrom" DESC LIMIT 1`,
        w.tenantId, w.heavyUserId, monday,
    );
    const settings = await direct.$queryRawUnsafe<Array<{ m: number }>>(`SELECT "defaultWeeklyMinutes" AS m FROM "TenantWorkloadSettings" WHERE "tenantId" = $1`, w.tenantId);
    const restore = inForce[0] ?? { weeklyMinutes: settings[0]?.m ?? 2400, calendarTeamId: null };
    await direct.$executeRawUnsafe(
        `INSERT INTO "MemberCapacity" ("id", "tenantId", "userId", "effectiveFrom", "weeklyMinutes", "calendarTeamId", "createdByUserId", "updatedAt")
         VALUES ('perf-over-' || $1, $1, $2, $3::date, 0, NULL, $2, now()), ('perf-back-' || $1, $1, $2, $4::date, $5, $6, $2, now())
         ON CONFLICT ("tenantId", "userId", "effectiveFrom") DO NOTHING`,
        w.tenantId, w.heavyUserId, monday, after, restore.weeklyMinutes, restore.calendarTeamId,
    );
}

/** A month of time off around today (3.5a): the window "My capacity and time off" reads. */
function monthWindow(): string {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    return `from=${day(-6)}&to=${day(35)}`;
}

/**
 * A date of time off no earlier run on this database recorded (3.5a): far in the future, from this process's start.
 * Each minute owns six days (the warm-up and five runs), so runs a minute apart never meet each other's dates.
 */
const TIME_OFF_BASE = Date.UTC(2100, 0, 1) + (Math.floor(Date.now() / 60_000) % 200_000) * 86_400_000 * 6;
function timeOffDay(run: number): string {
    return new Date(TIME_OFF_BASE + (run + 1) * 86_400_000).toISOString().slice(0, 10);
}

// ── Dashboards (3.6d) ──
const PERF_DASHBOARD_ID = 'perf-dashboard-list';
const PERF_LAYOUT_DASHBOARD_ID = 'perf-dashboard-layout';
const PERF_WIDGETS = [
    { type: 'COUNTS', config: { scope: { filters: {} }, window: { kind: 'weeks', weeks: 12 } }, position: { x: 0, y: 0 }, size: { w: 12, h: 3 } },
    { type: 'THROUGHPUT', config: { scope: { filters: {} }, window: { kind: 'weeks', weeks: 12 }, bin: 'week' }, position: { x: 0, y: 3 }, size: { w: 6, h: 6 } },
    { type: 'CUMULATIVE_FLOW', config: { scope: { filters: {} }, window: { kind: 'weeks', weeks: 12 } }, position: { x: 6, y: 3 }, size: { w: 6, h: 6 } },
];

/** The heavy member's personal dashboard with three widgets, and a shared one by the workspace's owner (written once). */
async function perfDashboards(direct: PrismaClient, w: PerfWorld): Promise<void> {
    await direct.dashboard.upsert({
        where: { id: PERF_DASHBOARD_ID },
        create: { id: PERF_DASHBOARD_ID, tenantId: w.tenantId, name: 'Perf dashboard', visibility: 'SHARED', createdByUserId: w.heavyUserId },
        update: {},
    });
    await direct.dashboard.upsert({
        where: { id: `${PERF_DASHBOARD_ID}-owner` },
        create: { id: `${PERF_DASHBOARD_ID}-owner`, tenantId: w.tenantId, name: 'Perf shared dashboard', visibility: 'SHARED', createdByUserId: w.approverCtx.userId },
        update: {},
    });
    await direct.dashboardWidget.deleteMany({ where: { dashboardId: PERF_DASHBOARD_ID } });
    await direct.dashboardWidget.createMany({
        data: PERF_WIDGETS.map((x) => ({ tenantId: w.tenantId, dashboardId: PERF_DASHBOARD_ID, type: x.type as 'COUNTS', configJson: x.config, x: x.position.x, y: x.position.y, w: x.size.w, h: x.size.h })),
    });
}

/** The heavy member's dashboard the layout write changes, at version 1 before the warm-up. */
async function perfLayoutDashboard(direct: PrismaClient, w: PerfWorld): Promise<void> {
    await direct.dashboard.deleteMany({ where: { id: PERF_LAYOUT_DASHBOARD_ID } });
    await direct.dashboard.create({ data: { id: PERF_LAYOUT_DASHBOARD_ID, tenantId: w.tenantId, name: 'Perf layout', visibility: 'PERSONAL', createdByUserId: w.heavyUserId } });
}

/** A workspace canvas for "Create work items" (4.2c), written once on the direct connection: the route reads the page alone. */
const PERF_CANVAS_ID = 'perf-canvas-items';
/**
 * The items are made in a project of their own, made once per test run through
 * the usecase, so the items the three scenarios make (111 a run) never sit in
 * a project the other scenarios read, and a project's appended sort keys (1,275
 * appends before the nightly rebalance must run) are never exhausted by
 * running the suite again on the same seed. They are made as the workspace's
 * owner (`as: 'approver'`), never the heavy member whose My Work the plan
 * checks read, and deleted once each scenario is counted (`removeCanvasItems`),
 * so the plan checks, which run after this suite in CI, read the seed's newest
 * live items and the seed's open items, not these.
 */
const PERF_CANVAS_PROJECT_PREFIX = `PC${Date.now().toString(36).toUpperCase().slice(-8)}`;
let perfCanvasProjectId: string | null = null;
async function perfCanvas(direct: PrismaClient, w: PerfWorld): Promise<void> {
    await direct.page.upsert({
        where: { id: PERF_CANVAS_ID },
        update: {},
        create: { id: PERF_CANVAS_ID, tenantId: w.tenantId, projectId: null, parentId: null, sortKey: 'zzzzzz', title: 'Perf canvas', kind: 'CANVAS', createdByUserId: w.heavyUserId },
    });
    if (perfCanvasProjectId) return;
    perfCanvasProjectId = (await createProject(w.ctx, { teamId: w.teamId, name: `Perf canvas items ${PERF_CANVAS_PROJECT_PREFIX}`, keyPrefix: PERF_CANVAS_PROJECT_PREFIX })).id;
}
async function removeCanvasItems(direct: PrismaClient, w: PerfWorld): Promise<void> {
    if (perfCanvasProjectId) await direct.$executeRawUnsafe(`DELETE FROM "WorkItem" WHERE "tenantId" = $1 AND "projectId" = $2`, w.tenantId, perfCanvasProjectId);
}
/** "Create work items" from `n` shapes, each run its own shape ids. */
function canvasItems(n: number): Scenario {
    return {
        name: `canvas: create work items from ${n} shape${n === 1 ? '' : 's'}`,
        file: `${ROUTES}/pages/[pageId]/canvas/work-items/route.ts`,
        method: 'POST',
        as: 'approver',
        setup: perfCanvas,
        teardown: removeCanvasItems,
        path: () => `/pages/${PERF_CANVAS_ID}/canvas/work-items`,
        params: () => ({ pageId: PERF_CANVAS_ID }),
        body: (w, run) => ({
            projectId: perfCanvasProjectId!,
            typeId: w.typeId,
            items: Array.from({ length: n }, (_, i) => ({ shapeId: `shape:perf${n}_${run + 1}_${i}`, title: `Perf shape ${i + 1}` })),
        }),
        budget: CANVAS_ITEMS_BUDGET[n]!,
        answers: (b) => (JSON.parse(b) as { items: unknown[] }).items.length === n,
    };
}
/**
 * 4.2c's create from shapes (docs/porting/maps/4.2.md, "Operations": a
 * constant plus the per-item create's own count): about 5 for the request and
 * 29 for each item (the create path's own, with its three hash-chained audit
 * entries), and the audit stream's flush (one read of the stream settings) at
 * each 100th entry the request buffers. Measured on a fresh 10k seed
 * (2026-12-10, each run settled as decision 558 says, whole suite and alone
 * alike): 34, 295 and 2,908. Before, the settle counted the "no previous data
 * key" read in each run (36 and 296, 35 in the whole suite), and the 100-shape
 * request's three flushes were never sent: the stream kept a spent flush in
 * `flushInFlight` after the first flush that found its buffer empty, so every
 * later flush of the workspace sent nothing (2,906; issue #166, fixed in
 * `audit-stream.ts`). The 100-shape budget is raised by those two of the three
 * reads with the fix; the other two budgets go down.
 */
/**
 * Imports' reads (5.5a; decision 776): the counts the 10k seed measured when they landed (2026-12-17), each the
 * route's own (the permission, the import or the item, and its parts), none per row; a budget only goes down.
 */
const IMPORT_BUDGET = { list: 4, page: 5, progress: 5, entities: 3, changes: 9 } as const;
const CANVAS_ITEMS_BUDGET: Record<number, number> = { 1: 34, 10: 295, 100: 2_908 };

/**
 * Statements per request (5.1d), measured on a fresh 10k seed (2026-12-17): the rules list 2 (the tenant binding,
 * the rules), the execution log's first page 2, an event rule's save 9 (the workspace's rule lock, the chain read,
 * the visibility read, the insert and its change notice, the audit entry and its chain) and a recurring rule's 11 (the
 * same, and the rules On counted, the workspace calendar read for its next fire).
 */
const AUTOMATION_BUDGET = { list: 2, log: 2, saveEvent: 9, saveRecurring: 11 } as const;

async function removePerfRules(direct: PrismaClient, w: PerfWorld): Promise<void> {
    await direct.automationRule.deleteMany({ where: { tenantId: w.tenantId, name: { startsWith: 'Perf rule ' } } });
}

function automationSave(kind: 'event' | 'recurring'): Scenario {
    return {
        name: `automations: save ${kind === 'event' ? 'an event rule' : 'a recurring rule'}`,
        file: `${ROUTES}/automation-rules/route.ts`,
        method: 'POST',
        as: 'approver',
        setup: removePerfRules,
        teardown: removePerfRules,
        path: () => '/automation-rules',
        body: (w, run) => ({
            name: `Perf rule ${kind} ${run + 1}`,
            triggerEvent: kind === 'event' ? 'WORK_ITEM_CREATED' : 'RULE_SCHEDULE_FIRED',
            ...(kind === 'recurring' ? { scheduleConfig: { kind: 'RECURRING', frequency: 'WORKING_DAYS', time: '09:15' } } : {}),
            actionType: 'NOTIFY',
            actionConfig: { words: 'Perf notice', userIds: [w.heavyUserId] },
            status: kind === 'event' ? 'DRAFT' : 'ENABLED',
        }),
        budget: kind === 'event' ? AUTOMATION_BUDGET.saveEvent : AUTOMATION_BUDGET.saveRecurring,
        answers: (b) => b.includes(`"name":"Perf rule ${kind}`),
    };
}

const SCENARIOS: Scenario[] = [
    // The list's reads (the list, a board column, My Work and the two live reads below) each read the paperclip's
    // count after the page: one grouped statement over the page's ids (owner decision 517 raised these five from 8 to 9).
    { name: 'list: one project, first page', file: `${ROUTES}/work-items/route.ts`, method: 'GET', path: (w) => `/work-items?projectId=${w.projectId}&limit=50`, budget: 9 },
    // Sub-phase 5.2a (docs/porting/maps/5.2.md, "Performance"): the public API's list is the internal list's plus the
    // key's verification, one statement (the key by its hash joined with its membership; its last use is stamped at
    // most once a minute, by the warm-up run here).
    {
        name: 'api v1: one project, first page, by an API key',
        file: 'src/app/api/v1/work-items/route.ts',
        method: 'GET',
        path: (w) => `/work-items?projectId=${w.projectId}&limit=50`,
        headers: () => ({ authorization: `Bearer ${PERF_API_KEY.plaintext}` }),
        setup: heavyMemberApiKey,
        teardown: removeHeavyMemberApiKey,
        budget: 10,
        answers: (b) => (JSON.parse(b) as { items: unknown[] }).items.length > 0,
    },
    { name: 'board: one column of the large project', file: `${ROUTES}/work-items/route.ts`, method: 'GET', path: (w) => `/work-items?projectId=${w.bigProjectId}&stateId=${w.stateId}&limit=50`, budget: 9 },
    { name: 'search: the command palette', file: `${ROUTES}/search/route.ts`, method: 'GET', path: () => `/search?q=${encodeURIComponent('задачата проекта')}&limit=20`, budget: 6 },
    // The palette's Pages group (4.1f), a route of its own so `/search` keeps its 6: the binding, the titles, the
    // content match, the matched pages' rows and the snippets' texts (5, measured on a fresh 10k seed, 2026-12-04;
    // estimated 7).
    { name: "search: the palette's Pages group", file: `${ROUTES}/search/pages/route.ts`, method: 'GET', path: () => `/search/pages?q=${encodeURIComponent('задачата проекта')}&limit=20`, budget: 5 },
    // Files (4.4b): the file-name search, a route of its own so `/search` keeps its 6 (the binding, the match, the
    // items' rows and their projects, the attachments and their files' names), and the detail's attachments read (the binding, the visible projects, the
    // item's gate and its project, the attachments and their files (Prisma's relation reads), the uploaders' names,
    // the file settings).
    // Measured on a fresh 10k seed, 2026-12-05: 6 and 8 (docs/performance.md, "Attachments (4.4b)").
    { name: 'search: file names', file: `${ROUTES}/search/files/route.ts`, method: 'GET', path: () => `/search/files?q=${encodeURIComponent('отчет')}&limit=20`, budget: 6 },
    {
        name: "detail: the item's attachments",
        file: `${ROUTES}/work-items/[workItemId]/attachments/route.ts`,
        method: 'GET',
        path: (w) => `/work-items/${w.attachmentItemId}/attachments`,
        params: (w) => ({ workItemId: w.attachmentItemId }),
        budget: 8,
    },
    // Pages' files (4.4c): the palette's page hits by a file's name, a route of its own so `/search/pages` keeps its 5,
    // and a page's attachments read (the page's gate, its files and its comments', the uploaders' names, the settings).
    { name: 'search: page file names', file: `${ROUTES}/search/page-files/route.ts`, method: 'GET', path: () => `/search/page-files?q=${encodeURIComponent('отчет')}&limit=20`, budget: 5 },
    {
        name: "a page's attachments",
        file: `${ROUTES}/pages/[pageId]/attachments/route.ts`,
        method: 'GET',
        path: (w) => `/pages/${w.attachmentPageId}/attachments`,
        params: (w) => ({ pageId: w.attachmentPageId }),
        budget: 8,
    },
    // Checklist records (4.5b; docs/porting/maps/4.5.md, "Performance"): the Records tab's first page (the visible
    // projects, the page, its two grouped counts, the people), the 300-check record's view whatever its size
    // (the record, its version's sections and checks, results, sign-offs, evidence, the newer version, people),
    // the move's preview, and the item's section.
    { name: 'records: the list', file: `${ROUTES}/checklist-records/route.ts`, method: 'GET', path: (w) => `/checklist-records?projectId=${w.projectId}`, budget: 6, answers: (b) => (JSON.parse(b) as { records: unknown[] }).records.length > 0 },
    {
        name: 'record: the view (300 checks)',
        file: `${ROUTES}/checklist-records/[recordId]/route.ts`,
        method: 'GET',
        path: (w) => `/checklist-records/${w.recordId}`,
        params: (w) => ({ recordId: w.recordId }),
        budget: 9,
        answers: (b) => (JSON.parse(b) as { counts: { checks: number } }).counts.checks === 300,
    },
    {
        name: 'record: the move preview (300 checks)',
        file: `${ROUTES}/checklist-records/[recordId]/move-preview/route.ts`,
        method: 'GET',
        path: (w) => `/checklist-records/${w.recordId}/move-preview?to=2`,
        params: (w) => ({ recordId: w.recordId }),
        budget: 10,
        answers: (b) => {
            const p = JSON.parse(b) as { toVersionNumber: number; removed: unknown[]; newChecks: unknown[]; needsNewAnswer: unknown[] };
            return p.toVersionNumber === 2 && p.removed.length === 1 && p.newChecks.length === 1 && p.needsNewAnswer.length <= 1;
        },
    },
    {
        name: "detail: the item's records",
        file: `${ROUTES}/work-items/[workItemId]/checklist-records/route.ts`,
        method: 'GET',
        path: (w) => `/work-items/${w.recordItemId}/checklist-records`,
        params: (w) => ({ workItemId: w.recordItemId }),
        budget: 10,
    },
    { name: 'detail: the item', file: `${ROUTES}/work-items/[workItemId]/route.ts`, method: 'GET', path: (w) => `/work-items/${w.itemId}`, params: (w) => ({ workItemId: w.itemId }), budget: 14 },
    // Live updates (4.3a, decision 430): the rows read of 100 changed items, and the list asked which of them it holds.
    // Both are the list's own select over the given ids: whatever the number of ids, never a statement per row (8 each,
    // measured on a fresh 10k seed; 9 since owner decision 517's paperclip count).
    { name: 'live: the rows read, 100 ids', file: `${ROUTES}/work-items/rows/route.ts`, method: 'GET', path: (w) => `/work-items/rows?ids=${w.changedItemIds.join(',')}`, budget: 9 },
    { name: "live: the list's ids filter, 100 ids", file: `${ROUTES}/work-items/route.ts`, method: 'GET', path: (w) => `/work-items?ids=${w.changedItemIds.join(',')}&limit=50`, budget: 9 },
    {
        name: 'my work: assigned to me',
        file: `${ROUTES}/work-items/route.ts`,
        method: 'GET',
        path: (w) => `/work-items?assigneeId=${w.heavyUserId}&stateCategory=BACKLOG,UNSTARTED,STARTED&limit=50`,
        budget: 9,
    },
    // Pages (4.1a; the map: "the page route in a fixed number of statements whatever the depth"). Measured on H3's
    // fresh 10k seed (issue #134): the deepest page 5 (the tenant binding, the page, its project, the breadcrumb in
    // one recursive statement, its subpages with their counts), a tree's top level 4 (the binding, the project, the
    // children and their counts); 4.1a's estimates were 7 and 5. A budget only goes down.
    { name: 'pages: the deepest page of the project', file: `${ROUTES}/pages/[pageId]/route.ts`, method: 'GET', path: (w) => `/pages/${w.pageLeafId}`, params: (w) => ({ pageId: w.pageLeafId }), budget: 5 },
    { name: "pages: the project's tree, top level", file: `${ROUTES}/pages/route.ts`, method: 'GET', path: (w) => `/pages?projectId=${w.projectId}`, budget: 4 },
    // The roadmap (3.2c): the map's budget is at most 7 statements whatever the workspace's size; 6 since 3.5b read
    // the calendars and their holidays' dates in one statement.
    { name: 'roadmap: the whole workspace', file: `${ROUTES}/roadmap/route.ts`, method: 'GET', path: () => '/roadmap', budget: 6 },
    { name: 'roadmap: grouped by goal', file: `${ROUTES}/roadmap/route.ts`, method: 'GET', path: () => '/roadmap?groupBy=goal', budget: 6 },
    // The calendar (3.3a): a month grid around today (42 days), the workspace's and one project's: the
    // tenant binding, the visible projects, the window's items, the undated count, the cycles, the
    // milestones and the working calendar with its holidays' dates (8 measured on the 10k seed, either way; 7 since
    // 3.5b read the calendars and their holidays in one statement).
    // Time entries (3.4b), as measured on the 10k seed: the week reads the context's settings, the entries and
    // their items (with their projects and types, Prisma's own statements); an item's time the context, the item and
    // its project, the total, the page and the people's names. The map proposed 4 and 3 counting neither the
    // context's statement nor Prisma's relation reads; none of these is per row.
    { name: 'time: a week of the heavy member', file: `${ROUTES}/time-entries/route.ts`, method: 'GET', path: (w) => `/time-entries?week=${w.timeWeek}`, budget: 5 },
    { name: "time: an item's time", file: `${ROUTES}/work-items/[workItemId]/time/route.ts`, method: 'GET', path: (w) => `/work-items/${w.timeItemId}/time`, params: (w) => ({ workItemId: w.timeItemId }), budget: 6 },
    // Timesheets (3.4c), as measured on the 10k seed: a week's status line (the tenant binding, the settings, the
    // week's row, its sums in one statement) and the Timesheets page's waiting weeks (the tenant binding, the page
    // with its people's names, its sums in one statement; the deciders' names when a row was decided).
    { name: "timesheets: a week's status", file: `${ROUTES}/timesheets/week/route.ts`, method: 'GET', path: (w) => `/timesheets/week?week=${w.timeWeek}`, budget: 4 },
    { name: 'timesheets: the waiting weeks', file: `${ROUTES}/timesheets/route.ts`, method: 'GET', as: 'approver', setup: heavyMemberSubmittedWeeks, path: () => '/timesheets?status=SUBMITTED', budget: 4 },
    // Capacity and time off (3.5a) and allocation (3.5b), as measured on the 10k seed (capacity, time off and
    // estimates seeded since 3.5b): the context's statement, the calendars with their holidays' dates (one statement),
    // the counts of unplaced work with each item's team's unit (one aggregate, which also names who holds open work),
    // the people (active, and deactivated holders) and their names, the default with the capacity rows and the
    // time-off dates (one statement), the counted items and the time recorded on them; a cell reads one person (and
    // their name; since 3.5c the others on their projects in the same read) in place of the counts and the people, and the
    // listed items' projects. A time-off month: the person,
    // its dates, the calendars and the person's capacity rows. None is per person or per item.
    { name: 'workload: capacity of every member, twelve weeks', file: `${ROUTES}/workload/route.ts`, method: 'GET', path: () => '/workload?weeks=12', budget: 8 },
    { name: "workload: My Work's line, the caller's two weeks", file: `${ROUTES}/workload/route.ts`, method: 'GET', path: () => '/workload?userId=me&weeks=2', budget: 8 },
    { name: "workload: the heavy member's next week, its items", file: `${ROUTES}/workload/cell/route.ts`, method: 'GET', path: () => `/workload/cell?userId=me&week=${nextMonday()}`, budget: 8 },
    // 3.5c: an over-capacity week, its items and the ways to rebalance it (every member's counted work in the item read,
    // the person and the others on their projects in the people read, their capacity in one): the cell's statements.
    {
        name: "workload: the heavy member's over-capacity week and its ways to rebalance",
        file: `${ROUTES}/workload/cell/route.ts`,
        method: 'GET',
        path: () => `/workload/cell?userId=me&week=${weekAfterNext()}`,
        setup: heavyMemberOverWeek,
        budget: 8,
        answers: (body) => body.includes('"assignTo":') && !body.includes('"rebalance":null'),
    },
    { name: "time off: the caller's month", file: `${ROUTES}/time-off/route.ts`, method: 'GET', path: () => `/time-off?${monthWindow()}`, budget: 5 },
    // Time totals and the export (3.4d), as measured on the 10k seed: the totals of a quarter by project, as the
    // heavy member (no money: the tenant binding, the aggregate, the projects' names: 3) and as the owner (also the
    // currency, the rate book, the approved weeks and the priced lines: 7); the export of a month as CSV by the
    // owner (the binding, the entries, the projects, the people, the items' keys and titles, the pricing reads and
    // the audit entry's statements: 11). None is per row: the items were read in chunks of 5,000 full rows, three
    // statements a chunk (13 at 10k, 31.6 at 100k, issue #166); now one statement whatever their number.
    { name: 'time totals: a quarter by project, no money', file: `${ROUTES}/time-totals/route.ts`, method: 'GET', path: (w) => `/time-totals?${quarterQuery(w.timeWeek)}&groupBy=project`, budget: 3 },
    { name: 'time totals: a quarter by project, priced', file: `${ROUTES}/time-totals/route.ts`, method: 'GET', as: 'approver', path: (w) => `/time-totals?${quarterQuery(w.timeWeek)}&groupBy=project`, budget: 7 },
    { name: "time export: a month's entries as CSV", file: `${ROUTES}/time-totals/export/route.ts`, method: 'GET', as: 'approver', path: (w) => `/time-totals/export?${monthQuery(w.timeWeek)}&format=csv`, budget: 11 },
    {
        name: AT_100K ? 'calendar: the largest project, a month grid (the workspace at 10k; decision 552)' : 'calendar: the workspace, a month grid',
        file: `${ROUTES}/work-items/calendar/route.ts`,
        method: 'GET',
        path: (w) => (AT_100K ? `/work-items/calendar?projectId=${w.bigProjectId}&${monthGrid()}` : `/work-items/calendar?${monthGrid()}`),
        budget: 7,
    },
    { name: 'calendar: one project, a month grid', file: `${ROUTES}/work-items/calendar/route.ts`, method: 'GET', path: (w) => `/work-items/calendar?projectId=${w.projectId}&${monthGrid()}`, budget: 7 },
    // ── Analytics (3.6a; the map's budget: at most 7 statements a read), as measured on the 10k seed: the tenant
    // binding, the scope's team when it is one project, the calendars, the filter's items when it names current
    // values, the read itself (counts: the categories now and the window's counts; durations: the completions,
    // the age and the points' labels; flow: the teams' units, the items followed and the sweep). Counts 5,
    // throughput 4 (a label filter 5), durations 7, flow with the burn-up 7. The cycle burn-up, 7 before 3.6a,
    // reads its team's calendar for its zone (decision 316): 8. Settled (decision 558), each counts one fewer, and
    // the budgets are those whole counts (decision 561): counts 4, throughput 3 (a label filter 4), durations 6,
    // flow with the burn-up 6, the cycle burn-up 7. ──
    { name: 'analytics: counts, the workspace, twelve weeks', file: `${ROUTES}/analytics/counts/route.ts`, method: 'GET', path: () => `/analytics/counts?${analyticsWindow()}`, budget: 4 },
    { name: 'analytics: throughput, the workspace, twelve weeks', file: `${ROUTES}/analytics/throughput/route.ts`, method: 'GET', path: () => `/analytics/throughput?${analyticsWindow()}&bin=week`, budget: 3 },
    { name: 'analytics: cycle time with age, a project', file: `${ROUTES}/analytics/durations/route.ts`, method: 'GET', path: (w) => `/analytics/durations?projectId=${w.bigProjectId}&${analyticsWindow()}&measure=cycle`, budget: 6 },
    { name: 'analytics: flow and the burn-up, a project', file: `${ROUTES}/analytics/flow/route.ts`, method: 'GET', path: (w) => `/analytics/flow?projectId=${w.bigProjectId}&${analyticsWindow()}&burnUp=1`, budget: 6 },
    { name: 'analytics: throughput, a label filter (current values)', file: `${ROUTES}/analytics/throughput/route.ts`, method: 'GET', path: (w) => `/analytics/throughput?labelId=${w.labelId}&${analyticsWindow()}`, budget: 4 },
    { name: 'cycles: the burn-up of the current cycle', file: `${ROUTES}/cycles/[cycleId]/burn-up/route.ts`, method: 'GET', path: (w) => `/cycles/${w.currentCycleId}/burn-up`, params: (w) => ({ cycleId: w.currentCycleId }), budget: 7 },
    // ── end of the 3.6a analytics block ──
    // ── Time waiting (3.6b; the map's budget: at most 7 statements a read): the tenant binding, the scope's team when it is
    // one project, the calendars, the review spans (the review rows' own seam), the record's one statement (the items,
    // their segments, the waiting-now items' keys and titles), and the parties' memberships and names (two statements:
    // the membership, then the encrypted name). Measured on the 10k seed: the workspace as the owner (every party's
    // row) 6, a project as the heavy member (its own row) 7. The workspace read's budget is its settled 6 (decision
    // 561); at 100k this scenario reads project AA (decision 552), a project's read, and keeps 7. ──
    {
        name: AT_100K ? 'analytics: time waiting, project AA as the owner, twelve weeks (the workspace at 10k; decision 552)' : 'analytics: time waiting, the workspace, twelve weeks',
        file: `${ROUTES}/analytics/waiting/route.ts`,
        method: 'GET',
        as: 'approver',
        path: (w) => (AT_100K ? `/analytics/waiting?projectId=${w.projectId}&${analyticsWindow()}` : `/analytics/waiting?${analyticsWindow()}`),
        budget: AT_100K ? 7 : 6,
    },
    { name: 'analytics: time waiting, a project', file: `${ROUTES}/analytics/waiting/route.ts`, method: 'GET', path: (w) => `/analytics/waiting?projectId=${w.bigProjectId}&${analyticsWindow()}`, budget: 7 },
    // ── end of the 3.6b time-waiting block ──
    // ── Forecasting (3.6c; the map's budget: at most 9 statements), as measured on a fresh 10k seed: the tenant
    // binding, the open items per project, the scope's projects, its team's name, the calendars, the first
    // recorded row, the completions per day and the record's rows: 8 (a cycle also reads its cycle: 9). ──
    { name: 'forecast: a project', file: `${ROUTES}/analytics/forecast/route.ts`, method: 'GET', path: (w) => `/analytics/forecast?projectId=${w.bigProjectId}`, budget: 8, answers: (b) => b.includes('"likely":{') },
    { name: 'forecast: the workspace', file: `${ROUTES}/analytics/forecast/route.ts`, method: 'GET', path: () => '/analytics/forecast?basedOn=workspace', budget: 8 },
    { name: 'forecast: the current cycle, from its team', file: `${ROUTES}/analytics/forecast/route.ts`, method: 'GET', path: (w) => `/analytics/forecast?teamId=${w.teamId}&cycleId=${w.currentCycleId}`, budget: 9 },
    // ── end of the 3.6c forecasting block ──
    // Dashboards (3.6d; the map's budget: a dashboard's list at most 4): the tenant binding, the heavy member's own and
    // every shared dashboard, and the memberships of the shared ones' creators (3 measured on a fresh 10k seed, the
    // list's budget since decision 561); one
    // dashboard read with its widgets and its creator's membership (4); and a layout write (the dashboard and its
    // widgets read, its version claimed, the widgets deleted and inserted as returned, the audit entry and its chain:
    // 15 measured, answered as written with no read back). The setup writes the heavy member's dashboards on the direct connection; each run's If-Match is the
    // version the run before left (the warm-up is run -1).
    { name: 'dashboards: the list', file: `${ROUTES}/dashboards/route.ts`, method: 'GET', setup: perfDashboards, path: () => '/dashboards', budget: 3, answers: (b) => b.includes(`"id":"${PERF_DASHBOARD_ID}"`) },
    // Automations (5.1d; docs/performance.md, "Automations (5.1d)"): the Rules tab's list, the Execution log's first page,
    // and a rule's save by the owner (an event rule, and a recurring rule, which also counts the rules On under the
    // workspace's rule lock and reads the workspace calendar for its next fire). Each save's rule is removed after.
    { name: 'automations: the rules list', file: `${ROUTES}/automation-rules/route.ts`, method: 'GET', path: () => '/automation-rules', budget: AUTOMATION_BUDGET.list },
    { name: 'automations: the execution log', file: `${ROUTES}/automation-executions/route.ts`, method: 'GET', path: () => '/automation-executions?limit=50', budget: AUTOMATION_BUDGET.log },
    automationSave('event'),
    automationSave('recurring'),
    {
        name: 'dashboards: one dashboard and its widgets',
        file: `${ROUTES}/dashboards/[dashboardId]/route.ts`,
        method: 'GET',
        setup: perfDashboards,
        path: () => `/dashboards/${PERF_DASHBOARD_ID}`,
        params: () => ({ dashboardId: PERF_DASHBOARD_ID }),
        budget: 4,
    },
    {
        name: 'create: one item with a description',
        file: `${ROUTES}/work-items/route.ts`,
        method: 'POST',
        path: () => '/work-items',
        body: (w, run) => ({ projectId: w.projectId, typeId: w.typeId, title: `Perf create ${run}`, description: 'Задачата на проекта and a description to index.' }),
        budget: 32,
    },
    // Imports (5.5a; decision 776): the workspace's imports, one import's page and the poll of one stopped half way
    // (Settings → Import reads it every five seconds while it runs), its refused rows, as the owner (`admin.manage`);
    // and an item's imported changes (its Activity), as the heavy member. The seed's imports
    // (`scripts/seed-scale/imports.ts`); `tests/perf/imports.test.ts` counts the dry run's start and the jobs.
    { name: "imports: the workspace's imports", file: `${ROUTES}/imports/route.ts`, method: 'GET', as: 'approver', path: () => '/imports', budget: IMPORT_BUDGET.list, answers: (b) => (JSON.parse(b) as { imports: unknown[] }).imports.length >= 5 },
    {
        name: "imports: one import's page",
        file: `${ROUTES}/imports/[importId]/route.ts`,
        method: 'GET',
        as: 'approver',
        path: (w) => `/imports/${w.recentImportId}`,
        params: (w) => ({ importId: w.recentImportId }),
        budget: IMPORT_BUDGET.page,
        answers: (b) => (JSON.parse(b) as { status: string }).status === 'COMPLETED',
    },
    {
        name: 'imports: the progress poll (an import stopped half way)',
        file: `${ROUTES}/imports/[importId]/route.ts`,
        method: 'GET',
        as: 'approver',
        path: (w) => `/imports/${w.stoppedImportId}`,
        params: (w) => ({ importId: w.stoppedImportId }),
        budget: IMPORT_BUDGET.progress,
        answers: (b) => {
            const d = JSON.parse(b) as { status: string; progress: { done: number; total: number } | null };
            return d.status === 'STOPPED' && !!d.progress && d.progress.done > 0 && d.progress.done < d.progress.total;
        },
    },
    {
        name: "imports: an import's refused rows",
        file: `${ROUTES}/imports/[importId]/entities/route.ts`,
        method: 'GET',
        as: 'approver',
        path: (w) => `/imports/${w.recentImportId}/entities?outcome=REFUSED`,
        params: (w) => ({ importId: w.recentImportId }),
        budget: IMPORT_BUDGET.entities,
        answers: (b) => JSON.stringify(JSON.parse(b)).includes('TITLE_MISSING'),
    },
    {
        name: "imports: an item's imported changes",
        file: `${ROUTES}/work-items/[workItemId]/imported-changes/route.ts`,
        method: 'GET',
        path: (w) => `/work-items/${w.importedChangeItemId}/imported-changes`,
        params: (w) => ({ workItemId: w.importedChangeItemId }),
        budget: IMPORT_BUDGET.changes,
        answers: (b) => {
            const d = JSON.parse(b) as { changes: unknown[]; source: unknown };
            return d.changes.length > 0 && d.source !== null;
        },
    },
    // A check result's write without an item (4.5b): each run changes the first check of the 300-check record
    // on the version the run before left (the seed leaves version 1; each write adds one).
    {
        name: 'record: record a result',
        file: `${ROUTES}/checklist-records/[recordId]/results/[checkId]/route.ts`,
        method: 'PUT',
        path: (w) => `/checklist-records/${w.recordId}/results/${w.recordCheckId}`,
        params: (w) => ({ recordId: w.recordId, checkId: w.recordCheckId }),
        body: (_w, run) => ({ value: run % 2 === 0 ? 'FAILED' : 'PASSED' }),
        headers: () => ({ 'if-match': `"${resultVersion++}"` }),
        setup: async (direct, w) => {
            resultVersion = (await direct.checkResult.findUniqueOrThrow({ where: { id: w.recordResultId }, select: { version: true } })).version;
        },
        budget: 15,
    },
    // Time entries (3.4b): adding time, a write of its own (the item gate, the week's lock, the day's total, the
    // insert, and its hash-chained audit entry). Each run a day of its own far in the future, so no day fills.
    {
        name: 'time: add an entry',
        file: `${ROUTES}/time-entries/route.ts`,
        method: 'POST',
        path: () => '/time-entries',
        body: (w, run) => ({ workItemId: w.timeItemId, workDate: `2099-01-${String(run + 2).padStart(2, '0')}`, minutes: 30 }),
        budget: 12,
    },
    // Timesheets (3.4c): submitting an empty week long past (the settings, the week's lock and row, its sums, the
    // insert, the audit entry; then, after the commit, the approvers found and their bells written), and an
    // approval of one of the heavy member's submitted weeks by the owner (the row, the lock, the claim, the
    // sums, the audit entry; then the person's bell). Each run a week of its own.
    {
        name: 'timesheets: submit a week',
        file: `${ROUTES}/timesheets/route.ts`,
        method: 'POST',
        setup: approvalOn,
        path: () => '/timesheets',
        body: (_w, run) => ({ week: mondayAfter('2001-01-01', run + 1 + WEEK_OFFSET) }),
        budget: 24,
    },
    {
        name: 'timesheets: approve a week',
        file: `${ROUTES}/timesheets/[timesheetId]/approve/route.ts`,
        method: 'POST',
        as: 'approver',
        setup: heavyMemberSubmittedWeeks,
        path: (_w, run) => `/timesheets/${submittedSheets.get(run)}/approve`,
        params: (_w, run) => ({ timesheetId: submittedSheets.get(run)! }),
        budget: 23,
    },
    {
        name: "dashboards: a layout write (the whole widget list)",
        file: `${ROUTES}/dashboards/[dashboardId]/widgets/route.ts`,
        method: 'PUT',
        setup: perfLayoutDashboard,
        path: () => `/dashboards/${PERF_LAYOUT_DASHBOARD_ID}/widgets`,
        params: () => ({ dashboardId: PERF_LAYOUT_DASHBOARD_ID }),
        headers: (_w, run) => ({ 'if-match': `"${run + 2}"` }),
        body: () => ({ widgets: PERF_WIDGETS }),
        budget: 15,
    },
    // "Create work items" from a canvas's shapes (4.2c): the page, the project's queue, one create per shape in one
    // transaction, the act's audit entry, then each item's bells after the commit.
    canvasItems(1),
    canvasItems(10),
    canvasItems(100),
    // Time off (3.5a): one's own date recorded, a write of its own (the person's lock, the membership FOR KEY SHARE,
    // the dates it names, the insert and two hash-chained audit entries). Each run a date of its own.
    {
        name: 'time off: record one date',
        file: `${ROUTES}/time-off/days/route.ts`,
        method: 'PUT',
        path: () => '/time-off/days',
        body: (_w, run) => ({ days: [{ day: timeOffDay(run), minutes: null, type: 'VACATION' }] }),
        budget: 11,
    },
];

function request(w: PerfWorld, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): NextRequest {
    return new NextRequest(`http://localhost/api/t/${w.slug}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.9', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
}

async function handlerFor(file: string, method: string): Promise<Handler> {
    const mod = (await import(`../../${file}`)) as Record<string, Handler>;
    const handler = mod[method];
    if (!handler) throw new Error(`${file} exports no ${method}`);
    return handler;
}

describe(`statements per request on the seeded database (PERF_SHAPE=${process.env.PERF_SHAPE || '10k'})`, () => {
    let direct: PrismaClient;
    let world: PerfWorld;
    const measured: Array<{ name: string; perRequest: number; budget: number }> = [];

    /**
     * Settle before a counted sample, outside its window (owner decision 558, issue #166): the audit stream's
     * buffers flushed (an audited request leaves its entry there, flushed five seconds later with a read of the
     * workspace's stream settings) and the workspace's data keys read afresh (its key, and the "no previous data
     * key" answer, cached for 30 s, `getTenantPreviousDek`). At 100k a long request (the time export, a week's
     * submit, a forecast) outlasted both, so the stream's read or the key's landed in some samples and not others
     * and the count was fractional. Settled before every sample, neither is ever due inside one; a request's own
     * statements are still counted whole, a stream flush the request set off itself (a full buffer of 100 entries)
     * included.
     */
    async function settle(): Promise<void> {
        await flushAllAuditStreams();
        clearTenantPreviousDekCache(world.tenantId);
        await getTenantPreviousDek(world.tenantId);
        await getTenantDek(world.tenantId);
    }

    /** The statements the database ran since the last reset (the counting query itself left out). */
    async function statementsSinceReset(): Promise<number> {
        const rows = await direct.$queryRawUnsafe<Array<{ calls: bigint | null }>>(
            `SELECT sum(s."calls") AS "calls"
               FROM pg_stat_statements s
              WHERE s."dbid" = (SELECT oid FROM pg_database WHERE datname = current_database())
                AND s."query" NOT ILIKE '%pg_stat_statements%'`,
        );
        return Number(rows[0]!.calls ?? 0);
    }

    /**
     * Run `fn` RUNS times and return the statements per run, with every response a success. Each run is its own
     * window: settled, the counters reset, the request, the count read at once (decision 558).
     */
    async function statementsPer(fn: (run: number) => Promise<Response>): Promise<number> {
        // Warm once (the Prisma client's first connection, cached reads), then count.
        expect((await fn(-1)).status).toBeLessThan(300);
        let total = 0;
        for (let run = 0; run < RUNS; run++) {
            await settle();
            await direct.$queryRawUnsafe('SELECT pg_stat_statements_reset()');
            const res = await fn(run);
            expect(res.status).toBeLessThan(300);
            // A flush the request set off itself (its 100th entry) is the request's: waited for and counted whole,
            // whenever its read reaches the database. Entries left below the threshold wait for the next settle.
            await __awaitAuditFlushesInFlight();
            total += await statementsSinceReset();
        }
        // Nothing this scenario left buffered lands in the next scenario's first window.
        await flushAllAuditStreams();
        return total / RUNS;
    }

    beforeAll(async () => {
        direct = directClient();
        const ext = await direct.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM pg_extension WHERE extname = 'pg_stat_statements'`);
        if (Number(ext[0]!.n) === 0) {
            throw new Error('perf: pg_stat_statements is not installed (scripts/ci-postgres.sh --pg-stat-statements, then CREATE EXTENSION in the seeded database)');
        }
        world = await loadPerfWorld(direct);
        getTenantCtxMock.mockImplementation(async () => ({ ...world.ctx, requestId: `perf-${Math.random()}` }));
        // At 100k (the nightly run) the fixture reads on a cold cache take longer than a test's 120 s.
    }, 600_000);

    afterAll(async () => {
        await direct?.$disconnect();
        await prisma.$disconnect();
        const lines = [
            `### Statements per request (${world?.shape ?? '?'})`,
            '',
            '| Scenario | Statements | Budget |',
            '|---|---:|---:|',
            ...measured.map((m) => `| ${m.name} | ${m.perRequest} | ${m.budget} |`),
            '',
        ];
        if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
        // The same table in the job's log (issue #166): the summary and the uploaded report can be out of reach, so the
        // log is where a failing night's counts live.
        process.stdout.write(`${lines.join('\n')}\n`);
        if (process.env.PERF_REPORT_DIR) {
            fs.mkdirSync(process.env.PERF_REPORT_DIR, { recursive: true });
            fs.writeFileSync(`${process.env.PERF_REPORT_DIR}/statements.json`, JSON.stringify(measured, null, 2));
        }
    });

    for (const s of SCENARIOS) {
        it(`${s.name}: at most ${s.budget} statements`, async () => {
            const handler = await handlerFor(s.file, s.method);
            await s.setup?.(direct, world);
            const ctx = s.as === 'approver' ? world.approverCtx : world.ctx;
            getTenantCtxMock.mockImplementation(async () => ({ ...ctx, requestId: `perf-${Math.random()}` }));
            let perRequest: number;
            try {
                perRequest = await statementsPer((run) =>
                    handler(request(world, s.method, s.path(world, run), s.body?.(world, run), s.headers?.(world, run)), { params: Promise.resolve({ tenantSlug: world.slug, ...(s.params?.(world, run) ?? {}) }) }),
                );
                measured.push({ name: s.name, perRequest, budget: s.budget });
                if (s.answers) {
                    const res = await handler(request(world, s.method, s.path(world, 0), s.body?.(world, 0), s.headers?.(world, 0)), { params: Promise.resolve({ tenantSlug: world.slug, ...(s.params?.(world, 0) ?? {}) }) });
                    expect({ name: s.name, answers: s.answers(await res.text()) }).toEqual({ name: s.name, answers: true });
                }
            } finally {
                await s.teardown?.(direct, world);
            }
            getTenantCtxMock.mockImplementation(async () => ({ ...world.ctx, requestId: `perf-${Math.random()}` }));
            // A whole number: every request ran the same statements.
            expect({ name: s.name, perRequest, whole: Number.isInteger(perRequest) }).toEqual({ name: s.name, perRequest, whole: true });
            expect({ name: s.name, perRequest, withinBudget: perRequest <= s.budget }).toEqual({ name: s.name, perRequest, withinBudget: true });
        });
    }

    it.each([
        ['one project', (w: PerfWorld) => `projectId=${w.projectId}`],
        ['assigned to me', (w: PerfWorld) => `assigneeId=${w.heavyUserId}&stateCategory=BACKLOG,UNSTARTED,STARTED`],
    ])('the list (%s) runs as many statements for 10 rows as for 100: nothing is read per row', async (_label, filter) => {
        const handler = await handlerFor(`${ROUTES}/work-items/route.ts`, 'GET');
        const countFor = (limit: number) =>
            statementsPer(() => handler(request(world, 'GET', `/work-items?${filter(world)}&limit=${limit}`), { params: Promise.resolve({ tenantSlug: world.slug }) }));
        const small = await countFor(10);
        const large = await countFor(100);
        expect({ small, large }).toEqual({ small, large: small });
    });

    /**
     * Decision 558 settles outside the count, never by taking statements out of it: a request's own extra statement
     * is still counted on every run, one on some runs only still makes the count fractional, and only what the
     * settle owns (the audit stream's buffered flush) is moved out of the window.
     */
    describe('the settled count (decision 558) still counts every statement a request runs', () => {
        const weekPath = (w: PerfWorld) => `/time-entries?week=${w.timeWeek}`;
        const run = async (w: PerfWorld) => (await handlerFor(`${ROUTES}/time-entries/route.ts`, 'GET'))(request(w, 'GET', weekPath(w)), { params: Promise.resolve({ tenantSlug: w.slug }) });
        const extra = () => prisma.$queryRawUnsafe('SELECT 1 AS "decision558"');

        it('one extra statement in every request is one more per request', async () => {
            const base = await statementsPer(() => run(world));
            const more = await statementsPer(async () => {
                const res = await run(world);
                await extra();
                return res;
            });
            expect({ base, more }).toEqual({ base, more: base + 1 });
        });

        it('an extra statement in one request of five leaves a fractional count, which the scenarios refuse', async () => {
            const base = await statementsPer(() => run(world));
            const some = await statementsPer(async (n) => {
                const res = await run(world);
                if (n === 0) await extra();
                return res;
            });
            expect(some).toBeCloseTo(base + 1 / RUNS, 10);
            expect(Number.isInteger(some)).toBe(false);
        });

        it("an audit entry a long request's predecessor left buffered is flushed by the settle, outside the window", async () => {
            const base = await statementsPer(() => run(world));
            // Each request takes more than the stream's five seconds and leaves an entry buffered, as an audited
            // request does. Unsettled, the entry's flush (a read of the stream settings) fell inside the next
            // request's window, as at 100k; settled, it runs before the window opens.
            const buffered = await statementsPer(async (n) => {
                await new Promise((resolve) => setTimeout(resolve, 5_300));
                const res = await run(world);
                streamAuditEvent({
                    id: `perf-558-${n}-${Date.now()}`,
                    entryHash: 'x',
                    previousHash: null,
                    tenantId: world.tenantId,
                    userId: world.heavyUserId,
                    actorType: 'USER',
                    entity: 'Perf',
                    entityId: 'decision-558',
                    action: 'PERF_SETTLE_PROOF',
                    detailsJson: {},
                    metadataJson: {},
                    requestId: null,
                    occurredAt: new Date().toISOString(),
                });
                return res;
            });
            expect({ base, buffered }).toEqual({ base, buffered: base });
        }, 120_000);
    });
});
