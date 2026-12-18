/**
 * Imports on the seeded database (sub-phase 5.5a; owner decision 776;
 * docs/porting/maps/5.5.md, "Performance"; docs/performance.md, "Imports
 * (5.5a)").
 *
 * The CSV import's jobs run here as the worker runs them
 * (`processImportDryRun`, `processImportWrite`), as the workspace's owner,
 * the queue replaced by a recorder (it issues no SQL). Four measurements:
 *
 *   1. Statements of "Start a dry run" through its real route (the import
 *      moved to CHECKING on its version, the job queued).
 *   2. Statements of the dry run's planning per 100 staged rows: the dry run
 *      of a 1,500-row file less that of a 500-row file, over ten. The map
 *      proposes 6 (the batch of records, the mapping's states and fields once
 *      a page); the budget is the count measured when this suite landed,
 *      accepted by decision 804, as the chunk's is.
 *   3. Statements of one import chunk of 100 items without comments (the
 *      map proposes 100 creates at 29 statements and 10 more), and the
 *      same chunk with a comment on every item, the difference per comment
 *      reported.
 *   4. `import-10k`, the map's throughput scenario: the 10k seed's sibling
 *      imports a 10,000-row file, the dry run's rows a second and the
 *      import's items a second reported, never judged: decision 776 sets the
 *      floor from the nightly figures, and until then there is none. A run
 *      whose counts do not reconcile fails, as a scenario that measured
 *      nothing does.
 *
 * Run alone, after every other perf suite and the latency harness
 * (`PERF_IMPORTS=1`; by decision 806 the last step of the nightly only). The suite makes and removes about 11,400 items and 23,000 staged
 * rows. Run among the other suites (before the comment-email suite and the
 * rest wrote after it), it left a seed on which a second run's plan checks
 * took other plans for two queries ("templates: open items of a project"
 * another index, "imports: staged rows by outcome" a sequential scan), where
 * without it, and with it run last, both held (2026-12-17, the 10k seed).
 * `npm run test:perf` skips it unless `PERF_IMPORTS=1`.
 *
 * The statement counts are settled as `statements.test.ts` settles them
 * (decision 558). Everything an import here writes is removed on the direct
 * connection once it is counted, pass or fail (`removeImport`): its project,
 * items and their records, its staged copy, the import itself and its bells,
 * so the suites after it read the seed as it was written. The audit entries
 * stay, as every write's do.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { NextRequest } from 'next/server';
import type { PrismaClient } from '@prisma/client';

import type { RequestContext } from '@/app-layer/types';

const getTenantCtxMock = jest.fn<Promise<RequestContext>, [unknown, unknown]>();
jest.mock('@/app-layer/context', () => ({
    getTenantCtx: (params: unknown, req: unknown) => getTenantCtxMock(params, req),
}));
const enqueued: Array<{ name: string; data: unknown }> = [];
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: async (name: string, data: unknown) => {
        enqueued.push({ name, data });
        return { id: `job-${enqueued.length}` };
    },
}));

// The files are staged on this suite's own upload volume, removed after it.
const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-import-staging-'));
process.env.FILE_UPLOAD_STAGING_PATH = stagingRoot;

import { POST as dryRunRoute } from '@/app/api/t/[tenantSlug]/imports/[importId]/dry-run/route';
import { resolveMemberContext } from '@/app-layer/context-system';
import { __awaitAuditFlushesInFlight, flushAllAuditStreams } from '@/app-layer/events/audit-stream';
import { processImportDryRun, processImportWrite } from '@/app-layer/usecases/import/import-run';
import { createCsvImport, getWorkImport, requestDryRun, setImportMapping, startImport } from '@/app-layer/usecases/import/work-import';
import type { CsvMapping } from '@/lib/import/csv-mapping';
import type { WorkImportDto } from '@/lib/import/types';
import { prisma } from '@/lib/prisma';
import { clearTenantPreviousDekCache, getTenantDek, getTenantPreviousDek } from '@/lib/security/tenant-key-manager';

import { directClient, loadPerfWorld, type PerfWorld } from './perf-world';

/** Repetitions per statement count: the count is the mean, which must be a whole number. */
const RUNS = 5;
/** The two file sizes whose dry runs' difference is the planning's statements per 100 rows. */
const DRY_RUN_SMALL = 500;
const DRY_RUN_LARGE = 1_500;
/** `import-10k`'s file (the map's "10,000-item fixture"). */
const THROUGHPUT_ROWS = Number(process.env.PERF_IMPORT_ROWS || 10_000);

/**
 * The statement budgets (docs/performance.md, "Imports (5.5a)"): the counts the 10k seed measured when this suite
 * landed (2026-12-17), each run settled; a budget only goes down. Two are above what the map proposed, and are put
 * to the owner rather than met by a change to the import here: the dry run's 6.8 per 100 staged rows (the map's 6
 * counted the planning walk alone, four a page of 100; staging the file and the first pass over the staged copy add
 * 0.8), and a chunk's 3,042 (the map's 100 × 29 + 10 = 2,910 took 4.2c's create from a canvas, 29 an item; an
 * imported item's create runs 30, and the chunk 42 around them).
 */
export const IMPORT_STATEMENT_BUDGETS = {
    dryRunStart: 13,
    dryRunPer100Rows: 6.8,
    chunk: 3_042,
} as const;

/**
 * `import-10k`'s floor, in items a second: none yet. Decision 776 sets it from the nightly run's figures
 * (docs/porting/maps/5.5.md, "Rules no decision names (5.5a, as built)"); until then the scenario reports.
 */
export const IMPORT_10K_FLOOR: { dryRunRowsPerSecond: number; importItemsPerSecond: number } | null = null;

const RUN = Date.now().toString(36).toUpperCase().slice(-5);
let seq = 0;

/** A key prefix no earlier run on this database took (prefixes are never reused). */
function freshPrefix(): string {
    return `PI${RUN}${(seq++).toString(36).toUpperCase()}`.slice(0, 10);
}

function stream(text: string): AsyncIterable<Uint8Array> {
    const bytes = new TextEncoder().encode(text);
    return (async function* () {
        for (let i = 0; i < bytes.length; i += 65_536) yield bytes.subarray(i, i + 65_536);
    })();
}

/** A file of `rows` rows, unique to this call (its SHA-256 is the source, so no two calls are one source's imports). */
function csv(rows: number, opts: { comments?: boolean } = {}): string {
    const tag = `${RUN}-${seq++}`;
    const lines = [opts.comments ? 'Issue key,Summary,Status,Description,Comment' : 'Issue key,Summary,Status,Description'];
    for (let i = 1; i <= rows; i++) {
        const status = i % 3 === 0 ? 'Done' : i % 3 === 1 ? 'Todo' : 'In progress';
        const cells = [`SRC-${i}`, `Imported row ${i} of ${tag}`, status, `About row ${i}`];
        if (opts.comments) cells.push(`A comment on row ${i}`);
        lines.push(cells.join(','));
    }
    return `${lines.join('\n')}\n`;
}

interface Workspace {
    tenantId: string;
    ctx: RequestContext;
    teamId: string;
    typeId: string;
    statuses: Record<string, string>;
}

/** Only when asked (the header): the other suites and the harness run first, on a seed this suite has not grown. */
const describeFn = process.env.PERF_IMPORTS === '1' ? describe : describe.skip;

describeFn(`imports on the seeded database (PERF_SHAPE=${process.env.PERF_SHAPE || '10k'}; PERF_IMPORTS=1)`, () => {
    let direct: PrismaClient;
    let world: PerfWorld;
    let main: Workspace;
    let sibling: Workspace;
    const made: Array<{ tenantId: string; importId: string }> = [];
    const started = new Date();
    const measured: Array<{ name: string; perRequest: number; budget: number | null }> = [];
    let throughput: { rows: number; dryRunSeconds: number; dryRunRowsPerSecond: number; importSeconds: number; importItemsPerSecond: number; floor: null } | null = null;

    async function settle(tenantId: string): Promise<void> {
        await flushAllAuditStreams();
        clearTenantPreviousDekCache(tenantId);
        await getTenantPreviousDek(tenantId);
        await getTenantDek(tenantId);
    }

    async function statementsSinceReset(): Promise<number> {
        const rows = await direct.$queryRawUnsafe<Array<{ calls: bigint | null }>>(
            `SELECT sum(s."calls") AS "calls" FROM pg_stat_statements s
              WHERE s."dbid" = (SELECT oid FROM pg_database WHERE datname = current_database()) AND s."query" NOT ILIKE '%pg_stat_statements%'`,
        );
        return Number(rows[0]!.calls ?? 0);
    }

    /**
     * Run `fn` RUNS times after one warm-up, each its own settled window; the statements per run. `prepare` runs
     * before each window (never counted) and hands `fn` what it made.
     */
    async function statementsPer<T>(tenantId: string, prepare: (run: number) => Promise<T>, fn: (run: number, made: T) => Promise<void>): Promise<number> {
        await fn(-1, await prepare(-1));
        let total = 0;
        for (let run = 0; run < RUNS; run++) {
            const input = await prepare(run);
            await settle(tenantId);
            await direct.$queryRawUnsafe('SELECT pg_stat_statements_reset()');
            await fn(run, input);
            await __awaitAuditFlushesInFlight();
            total += await statementsSinceReset();
        }
        await flushAllAuditStreams();
        return total / RUNS;
    }

    async function workspace(tenantId: string, ctx: RequestContext, teamId: string): Promise<Workspace> {
        const states = await direct.$queryRawUnsafe<Array<{ id: string; category: string }>>(
            `SELECT DISTINCT ON ("category") "id", "category"::text AS "category" FROM "WorkflowState"
              WHERE "tenantId" = $1 AND "teamId" = $2 AND "category" IN ('UNSTARTED', 'STARTED', 'DONE') ORDER BY "category", "sortKey", "id"`,
            tenantId,
            teamId,
        );
        const of = (c: string) => states.find((s) => s.category === c)?.id ?? (() => { throw new Error(`perf: team ${teamId} has no ${c} state`); })();
        // The type the statements suite creates with (`world.typeId`), by its name in the other workspace.
        const type = await direct.$queryRawUnsafe<Array<{ id: string }>>(
            `SELECT t."id" FROM "WorkItemType" t WHERE t."tenantId" = $1 AND t."archivedAt" IS NULL AND t."name" = (SELECT "name" FROM "WorkItemType" WHERE "id" = $2)`,
            tenantId,
            world.typeId,
        );
        if (!type[0]) throw new Error(`perf: no type named as ${world.typeId} in ${tenantId}`);
        return { tenantId, ctx, teamId, typeId: type[0].id, statuses: { todo: of('UNSTARTED'), 'in progress': of('STARTED'), done: of('DONE') } };
    }

    function mapping(w: Workspace, comments: boolean): CsvMapping {
        return {
            version: 1,
            target: { kind: 'new', teamId: w.teamId, name: `Perf import ${RUN}`, keyPrefix: freshPrefix() },
            columns: [{ target: 'sourceKey' }, { target: 'title' }, { target: 'status' }, { target: 'description' }, ...(comments ? [{ target: 'comment' as const }] : [])],
            statuses: w.statuses,
            types: {},
            defaultTypeId: w.typeId,
            priorities: {},
            defaults: {},
        };
    }

    /** An uploaded and mapped file (never counted): the import, MAPPING. */
    async function mapped(w: Workspace, rows: number, comments = false): Promise<WorkImportDto> {
        const imp = await createCsvImport(w.ctx, stream(csv(rows, { comments })), { fileName: `perf-${RUN}.csv` });
        made.push({ tenantId: w.tenantId, importId: imp.id });
        return setImportMapping(w.ctx, imp.id, mapping(w, comments), imp.version);
    }

    /** A checked file: mapped, its dry run requested and run. */
    async function checked(w: Workspace, rows: number, comments = false): Promise<WorkImportDto> {
        const imp = await mapped(w, rows, comments);
        await requestDryRun(w.ctx, imp.id, imp.version);
        await processImportDryRun({ tenantId: w.tenantId, importId: imp.id });
        const dto = await getWorkImport(w.ctx, imp.id);
        expect({ id: dto.id, status: dto.status, rows: dto.dryRun?.rows }).toEqual({ id: dto.id, status: 'CHECKED', rows });
        return dto;
    }

    async function cursorOf(importId: string): Promise<{ status: string; ordinal: number; phase: string | null }> {
        const row = await direct.workImport.findUniqueOrThrow({ where: { id: importId }, select: { status: true, cursorJson: true } });
        const cursor = row.cursorJson as { phase?: string; ordinal?: number } | null;
        return { status: row.status, ordinal: cursor?.phase === 'items' ? (cursor.ordinal ?? 0) : -1, phase: cursor?.phase ?? null };
    }

    /** One job of the chain, as the worker runs the one queued: the project's phase or the chunk at the cursor. */
    async function nextJob(w: Workspace, importId: string): Promise<void> {
        const c = await cursorOf(importId);
        await processImportWrite({ tenantId: w.tenantId, importId, ordinal: c.ordinal });
    }

    /** Everything an import wrote, on the direct connection (never counted). */
    async function removeImport(tenantId: string, importId: string): Promise<void> {
        const rows = await direct.$queryRawUnsafe<Array<{ islestoneId: string }>>(
            `SELECT "islestoneId" FROM "ImportedEntity" WHERE "tenantId" = $1 AND "firstImportId" = $2 AND "entityKind" = 'PROJECT'`,
            tenantId,
            importId,
        );
        for (const { islestoneId: projectId } of rows) {
            // guardrail-allow: n+1 — the fixture's cleanup, an import's one project, never measured.
            await direct.$executeRawUnsafe(`DELETE FROM "WorkItem" WHERE "tenantId" = $1 AND "projectId" = $2`, tenantId, projectId);
            await direct.$executeRawUnsafe(`DELETE FROM "WorkItemTransition" WHERE "tenantId" = $1 AND "projectId" = $2`, tenantId, projectId);
            await direct.$executeRawUnsafe(`DELETE FROM "Project" WHERE "tenantId" = $1 AND "id" = $2`, tenantId, projectId);
        }
        await direct.$executeRawUnsafe(`DELETE FROM "ImportedEntity" WHERE "tenantId" = $1 AND ("firstImportId" = $2 OR "lastImportId" = $2)`, tenantId, importId);
        await direct.$executeRawUnsafe(`DELETE FROM "WorkImport" WHERE "tenantId" = $1 AND "id" = $2`, tenantId, importId);
    }

    beforeAll(async () => {
        direct = directClient();
        const ext = await direct.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM pg_extension WHERE extname = 'pg_stat_statements'`);
        if (Number(ext[0]!.n) === 0) throw new Error('perf: pg_stat_statements is not installed (scripts/ci-postgres.sh --pg-stat-statements)');
        world = await loadPerfWorld(direct);
        main = await workspace(world.tenantId, world.approverCtx, world.teamId);
        const sib = await direct.$queryRawUnsafe<Array<{ tenantId: string; userId: string }>>(
            `SELECT m."tenantId", m."userId" FROM "TenantMembership" m JOIN "Tenant" t ON t."id" = m."tenantId"
              WHERE t."slug" = $1 AND m."role" = 'OWNER' AND m."status" = 'ACTIVE' ORDER BY m."userId" LIMIT 1`,
            `${world.slug}-sibling`,
        );
        const siblingCtx = await resolveMemberContext({ tenantId: sib[0]!.tenantId, userId: sib[0]!.userId, job: 'perf' });
        if (!siblingCtx) throw new Error('perf: the sibling workspace owner does not resolve');
        // The sibling's largest project's team: its states are the ones a file maps onto.
        const team = await direct.$queryRawUnsafe<Array<{ teamId: string }>>(
            `SELECT "teamId" FROM "WorkItem" WHERE "tenantId" = $1 GROUP BY "teamId" ORDER BY count(*) DESC, "teamId" LIMIT 1`,
            sib[0]!.tenantId,
        );
        sibling = await workspace(sib[0]!.tenantId, { ...siblingCtx, requestId: 'perf-sibling' }, team[0]!.teamId);
        getTenantCtxMock.mockImplementation(async () => ({ ...world.approverCtx, requestId: `perf-${Math.random()}` }));
    }, 600_000);

    afterAll(async () => {
        try {
            for (const m of made) await removeImport(m.tenantId, m.importId);
            // The bells the completed imports rang (decision 739), so no later read meets them.
            await direct?.$executeRawUnsafe(
                `DELETE FROM "Notification" WHERE "tenantId" = ANY($1::text[]) AND "type"::text IN ('IMPORT_COMPLETED', 'IMPORT_FAILED') AND "createdAt" >= $2`,
                [...new Set(made.map((m) => m.tenantId))],
                started,
            );
        } finally {
            fs.rmSync(stagingRoot, { recursive: true, force: true });
            await direct?.$disconnect();
            await prisma.$disconnect();
        }
        const lines = [
            `### Imports (${world?.shape ?? '?'})`,
            '',
            '| Measurement | Statements | Budget |',
            '|---|---:|---:|',
            ...measured.map((m) => `| ${m.name} | ${m.perRequest} | ${m.budget ?? '(reported)'} |`),
            '',
            throughput
                ? `\`import-10k\` (reported, no floor yet: decision 776): ${throughput.rows} rows, the dry run ${throughput.dryRunSeconds} s (${throughput.dryRunRowsPerSecond} rows/s), the import ${throughput.importSeconds} s (${throughput.importItemsPerSecond} items/s)`
                : '`import-10k`: not measured',
            '',
        ];
        if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
        process.stdout.write(`${lines.join('\n')}\n`);
        if (process.env.PERF_REPORT_DIR) {
            fs.mkdirSync(process.env.PERF_REPORT_DIR, { recursive: true });
            fs.writeFileSync(`${process.env.PERF_REPORT_DIR}/imports.json`, JSON.stringify({ statements: measured, throughput }, null, 2));
        }
    });

    it(`"Start a dry run" through its route: at most ${IMPORT_STATEMENT_BUDGETS.dryRunStart} statements`, async () => {
        let previous: string | null = null;
        const perRequest = await statementsPer(
            main.tenantId,
            async () => {
                // The import before it out of CHECKING first (one at a time in a workspace, decision 740).
                if (previous) await processImportDryRun({ tenantId: main.tenantId, importId: previous });
                return mapped(main, 20);
            },
            async (_run, imp) => {
                const res = await dryRunRoute(
                    new NextRequest(`http://localhost/api/t/${world.slug}/imports/${imp.id}/dry-run`, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.9', 'if-match': `"${imp.version}"` },
                    }),
                    { params: Promise.resolve({ tenantSlug: world.slug, importId: imp.id }) },
                );
                expect(res.status).toBe(200);
                previous = imp.id;
            },
        );
        if (previous) await processImportDryRun({ tenantId: main.tenantId, importId: previous });
        measured.push({ name: 'Start a dry run (the route)', perRequest, budget: IMPORT_STATEMENT_BUDGETS.dryRunStart });
        expect({ perRequest, whole: Number.isInteger(perRequest) }).toEqual({ perRequest, whole: true });
        expect({ perRequest, withinBudget: perRequest <= IMPORT_STATEMENT_BUDGETS.dryRunStart }).toEqual({ perRequest, withinBudget: true });
    }, 600_000);

    it(`the dry run's planning: at most ${IMPORT_STATEMENT_BUDGETS.dryRunPer100Rows} statements per 100 staged rows`, async () => {
        const ofSize = (rows: number) =>
            statementsPer(
                main.tenantId,
                async () => {
                    const imp = await mapped(main, rows);
                    await requestDryRun(main.ctx, imp.id, imp.version);
                    return imp.id;
                },
                async (_run, id) => {
                    const r = await processImportDryRun({ tenantId: main.tenantId, importId: id });
                    expect({ id, outcome: r.outcome, rows: r.rows }).toEqual({ id, outcome: 'done', rows });
                },
            );
        const small = await ofSize(DRY_RUN_SMALL);
        const large = await ofSize(DRY_RUN_LARGE);
        const per100 = (large - small) / ((DRY_RUN_LARGE - DRY_RUN_SMALL) / 100);
        measured.push({ name: `a dry run of ${DRY_RUN_SMALL} rows`, perRequest: small, budget: null });
        measured.push({ name: `a dry run of ${DRY_RUN_LARGE} rows`, perRequest: large, budget: null });
        measured.push({ name: 'the dry run per 100 staged rows', perRequest: per100, budget: IMPORT_STATEMENT_BUDGETS.dryRunPer100Rows });
        expect({ small, large, whole: Number.isInteger(small) && Number.isInteger(large) }).toEqual({ small, large, whole: true });
        expect({ per100, withinBudget: per100 <= IMPORT_STATEMENT_BUDGETS.dryRunPer100Rows }).toEqual({ per100, withinBudget: true });
    }, 1_200_000);

    /** The statements of the chunks after the first, each of 100 items; the import run to its end afterwards. */
    async function chunkStatements(comments: boolean): Promise<number> {
        // The project's phase and the first chunk are never counted; five chunks of 100 are, then the completion.
        const imp = await checked(main, 100 * (RUNS + 2), comments);
        await startImport(main.ctx, imp.id, imp.version);
        await nextJob(main, imp.id);
        expect((await cursorOf(imp.id)).phase).toBe('items');
        const perChunk = await statementsPer(
            main.tenantId,
            async () => cursorOf(imp.id),
            async (_run, before) => {
                await processImportWrite({ tenantId: main.tenantId, importId: imp.id, ordinal: before.ordinal });
                const after = await cursorOf(imp.id);
                expect({ from: before.ordinal, to: after.ordinal }).toEqual({ from: before.ordinal, to: before.ordinal + 100 });
            },
        );
        for (let i = 0; i < 3 && (await cursorOf(imp.id)).status === 'IMPORTING'; i++) await nextJob(main, imp.id);
        const done = await getWorkImport(main.ctx, imp.id);
        expect({ status: done.status, created: done.outcome?.counts.WORK_ITEM?.CREATED }).toEqual({ status: 'COMPLETED', created: 100 * (RUNS + 2) });
        return perChunk;
    }

    it(`one import chunk of 100 items: at most ${IMPORT_STATEMENT_BUDGETS.chunk} statements`, async () => {
        const plain = await chunkStatements(false);
        measured.push({ name: 'one import chunk of 100 items', perRequest: plain, budget: IMPORT_STATEMENT_BUDGETS.chunk });
        const withComments = await chunkStatements(true);
        measured.push({ name: 'one import chunk of 100 items, each with a comment', perRequest: withComments, budget: null });
        measured.push({ name: 'each comment of a chunk', perRequest: (withComments - plain) / 100, budget: null });
        expect({ plain, whole: Number.isInteger(plain) }).toEqual({ plain, whole: true });
        expect({ plain, withinBudget: plain <= IMPORT_STATEMENT_BUDGETS.chunk }).toEqual({ plain, withinBudget: true });
    }, 1_200_000);

    it(`import-10k: the sibling imports ${THROUGHPUT_ROWS} rows (its rows and items a second reported, not judged)`, async () => {
        const imp = await mapped(sibling, THROUGHPUT_ROWS);
        await requestDryRun(sibling.ctx, imp.id, imp.version);
        const t0 = performance.now();
        await processImportDryRun({ tenantId: sibling.tenantId, importId: imp.id });
        const dryRunMs = performance.now() - t0;
        const checkedImport = await getWorkImport(sibling.ctx, imp.id);
        expect({ status: checkedImport.status, rows: checkedImport.dryRun?.rows, created: checkedImport.dryRun?.counts.WORK_ITEM?.CREATED }).toEqual({
            status: 'CHECKED',
            rows: THROUGHPUT_ROWS,
            created: THROUGHPUT_ROWS,
        });
        await startImport(sibling.ctx, imp.id, checkedImport.version);
        const t1 = performance.now();
        // Every job of the chain, one after another as the worker takes them: the project, each chunk, the completion.
        for (let i = 0; i < THROUGHPUT_ROWS / 100 + 5 && (await cursorOf(imp.id)).status === 'IMPORTING'; i++) await nextJob(sibling, imp.id);
        const importMs = performance.now() - t1;
        const done = await getWorkImport(sibling.ctx, imp.id);
        // The import's counts are the dry run's (H5): a run that did not reconcile measured nothing.
        expect({ status: done.status, counts: done.outcome?.counts }).toEqual({ status: 'COMPLETED', counts: checkedImport.dryRun?.counts });
        throughput = {
            rows: THROUGHPUT_ROWS,
            dryRunSeconds: Math.round(dryRunMs / 100) / 10,
            dryRunRowsPerSecond: Math.round(THROUGHPUT_ROWS / (dryRunMs / 1000)),
            importSeconds: Math.round(importMs / 100) / 10,
            importItemsPerSecond: Math.round(THROUGHPUT_ROWS / (importMs / 1000)),
            floor: null,
        };
        expect(IMPORT_10K_FLOOR).toBeNull();
        expect(throughput.importItemsPerSecond).toBeGreaterThan(0);
    }, 3_600_000);
});
