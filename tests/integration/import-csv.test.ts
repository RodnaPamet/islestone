/**
 * CSV import, end to end against a real Postgres (sub-phase 5.5a;
 * docs/imports.md; owner decisions 725 to 741; Hardening H5 on CSV).
 *
 * The chain's jobs run here as the worker runs them (`processImportDryRun`,
 * `processImportWrite`, `processImportUndo`), the queue replaced by a
 * recorder. What it holds:
 *
 *   - the dry run's counts equal the import's, kind by kind and outcome by
 *     outcome, never within a tolerance, and its refused rows by code;
 *   - an interrupted import (stopped between chunks, a chunk caught by the
 *     stop, a chunk delivered twice) resumed writes every row once;
 *   - a second run of the same file changes nothing (all UNCHANGED), and a
 *     file with changed rows updates them, keeps what someone edited in
 *     Islestone and creates what is new;
 *   - keys: a new project with the file's prefix keeps the file's numbers,
 *     and a key the project already used is renumbered;
 *   - people: an exact address is a suggestion until confirmed;
 *   - the importer gone stops the chain IMPORTER_GONE;
 *   - one import at a time in a workspace (decision 740);
 *   - "Undo import" deletes what nobody changed and keeps what someone did,
 *     and "Import again" restores what an undo removed;
 *   - the arrival row: an imported done item is no completion, and an
 *     imported item's later change in Islestone is.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { PrismaClient } from '@prisma/client';

import { processImportDryRun, processImportStagedPurge, processImportUndo, processImportWatchdog, processImportWrite } from '@/app-layer/usecases/import/import-run';
import {
    cancelImport,
    createCsvImport,
    getWorkImport,
    listImportPeople,
    requestDryRun,
    resumeImport,
    setImportMapping,
    setImportPeople,
    startImport,
    stopImport,
    undoImport,
} from '@/app-layer/usecases/import/work-import';
import { removeTenantMember } from '@/app-layer/usecases/tenant-admin';
import { setWorkItemState, updateWorkItem } from '@/app-layer/usecases/work-item';
import { WorkItemTransitionRepository } from '@/app-layer/repositories/WorkItemTransitionRepository';
import { verifyAuditChain } from '@/lib/audit';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { sameCounts } from '@/lib/import/counts';
import type { CsvMapping } from '@/lib/import/csv-mapping';
import type { WorkImportDto } from '@/lib/import/types';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { createWorkItemWorkspace, type WorkItemWorkspace } from '../helpers/work-item-workspace';

import { DB_AVAILABLE } from './db-helper';

const enqueued: Array<{ name: string; data: unknown }> = [];
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: async (name: string, data: unknown) => {
        enqueued.push({ name, data });
        return { id: `job-${enqueued.length}` };
    },
}));

// The CSVs are staged on this suite's own upload volume, removed after it.
const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'import-csv-staging-'));
process.env.FILE_UPLOAD_STAGING_PATH = stagingRoot;
afterAll(() => fs.rmSync(stagingRoot, { recursive: true, force: true }));

const describeFn = DB_AVAILABLE ? describe : describe.skip;

/** `IMPORT_CSV_ROWS`: unset is 2,000; else a whole number from 2,000 to 100,000 (decision 740's bound). */
function importRows(raw: string | undefined): number {
    if (raw === undefined || raw === '') return 2_000;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 2_000 || n > 100_000) throw new Error(`IMPORT_CSV_ROWS must be a whole number from 2,000 to 100,000, not "${raw}"`);
    return n;
}
const TAG = `impcsv${Date.now().toString(36)}`;

function stream(text: string): AsyncIterable<Uint8Array> {
    const bytes = new TextEncoder().encode(text);
    return (async function* () {
        for (let i = 0; i < bytes.length; i += 65_536) yield bytes.subarray(i, i + 65_536);
    })();
}

/** A CSV cell, quoted when it must be. */
const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const csvOf = (rows: string[][]) => rows.map((r) => r.map(cell).join(',')).join('\n') + '\n';

describeFn('CSV import (5.5a, H5 on CSV)', () => {
    let prisma: PrismaClient;
    let ws: WorkItemWorkspace;

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        ws = await createWorkItemWorkspace(prisma, TAG);
    });

    afterAll(async () => {
        if (!process.env.KEEP_DB) await resetDatabase(prisma);
    });

    const reason = async (p: Promise<unknown>) => {
        try {
            await p;
            return 'fulfilled';
        } catch (err) {
            const e = err as { status?: number; details?: { reason?: string } };
            return `${e.status} ${e.details?.reason}`;
        }
    };

    function mappingFor(target: CsvMapping['target'], columns: CsvMapping['columns'], extra: Partial<CsvMapping> = {}): CsvMapping {
        return {
            version: 1,
            target,
            columns,
            statuses: { todo: ws.states.Todo!.id, 'in progress': ws.states['In progress']!.id, done: ws.states.Done!.id },
            types: {},
            defaultTypeId: ws.typeId,
            priorities: {},
            defaults: {},
            ...extra,
        };
    }

    /** Upload, map and check a file: the import, checked. */
    async function checked(csv: string, mapping: CsvMapping, opts: { previousImportId?: string } = {}): Promise<WorkImportDto> {
        let imp = await createCsvImport(ws.owner, stream(csv), { fileName: `${TAG}.csv`, ...(opts.previousImportId ? { previousImportId: opts.previousImportId } : {}) });
        imp = await setImportMapping(ws.owner, imp.id, mapping, imp.version);
        imp = await requestDryRun(ws.owner, imp.id, imp.version);
        await processImportDryRun({ tenantId: ws.tenantId, importId: imp.id });
        return getWorkImport(ws.owner, imp.id);
    }

    /** Run the chain's chunks as the worker would, at most `chunks` of them (each chunk is one job). */
    async function runChunks(id: string, chunks = 1_000): Promise<WorkImportDto> {
        for (let i = 0; i < chunks; i++) {
            const row = await prisma.workImport.findUniqueOrThrow({ where: { id }, select: { status: true, cursorJson: true } });
            if (row.status !== 'IMPORTING') break;
            const cursor = row.cursorJson as { phase?: string; ordinal?: number } | null;
            await processImportWrite({ tenantId: ws.tenantId, importId: id, ordinal: cursor?.phase === 'items' ? (cursor.ordinal ?? 0) : -1 });
        }
        return getWorkImport(ws.owner, id);
    }

    const itemsOf = (projectId: string) =>
        prisma.workItem.findMany({ where: { tenantId: ws.tenantId, projectId, deletedAt: null }, select: { id: true, number: true, title: true, parentId: true, stateCategory: true, version: true, sortKey: true }, orderBy: { number: 'asc' } });

    // ── 2,000 rows, 50,000 at night: the dry run's counts are the import's (H5) ─

    /**
     * The fixture's rows: 2,000 on a pull request; `IMPORT_CSV_ROWS` (50,000)
     * in the nightly `import-50k` job of `.github/workflows/perf.yml`. Every
     * count below is derived from it. The tests that walk the whole file keep
     * the project's 30 s at 2,000 rows; the nightly gives them three times
     * that share per row, as the concurrency suite's `scaledTimeout` scales
     * its time, since a chunk slows as its project grows (measured: about 50
     * items a second at 10,000 items on the development machine).
     */
    const BIG = importRows(process.env.IMPORT_CSV_ROWS);
    const scaled = (ms = 30_000) => (BIG === 2_000 ? ms : Math.ceil(ms * (BIG / 2_000) * 3));
    /** Every 250th row has no title; every 50th carries a comment. */
    const REFUSED = Math.floor(BIG / 250);
    const COMMENTS = Math.floor(BIG / 50) - REFUSED;
    const bigRows = (): string[][] => {
        const rows: string[][] = [['Issue key', 'Summary', 'Status', 'Description', 'Parent', 'Comment']];
        for (let i = 1; i <= BIG; i++) {
            const title = i % 250 === 0 ? '' : `Row ${i}`; // every 250th row refused: no title
            const status = i % 3 === 0 ? 'Done' : i % 3 === 1 ? 'Todo' : 'In progress';
            const parent = i % 10 === 0 ? `BIG-${i - 1}` : i === 7 ? 'BIG-999999' : ''; // one parent the file does not hold
            const comment = i % 50 === 0 ? `A comment on ${i}` : '';
            rows.push([`BIG-${i}`, title, status, `About row ${i}`, parent, comment]);
        }
        return rows;
    };
    const bigMapping = () =>
        mappingFor({ kind: 'new', teamId: ws.teamId, name: 'Big import', keyPrefix: 'BIG' }, [{ target: 'sourceKey' }, { target: 'title' }, { target: 'status' }, { target: 'description' }, { target: 'parent' }, { target: 'comment' }]);

    let big: WorkImportDto;

    it(`checks ${BIG} rows: what the import will do, the refused rows by code and the keys kept`, async () => {
        big = await checked(csvOf(bigRows()), bigMapping());
        expect(big.status).toBe('CHECKED');
        const dry = big.dryRun!;
        expect(dry.rows).toBe(BIG);
        expect(dry.counts.WORK_ITEM).toEqual({ CREATED: BIG - REFUSED, REFUSED });
        // A comment cell on every 50th row; those on the refused rows are not written.
        expect(dry.counts.COMMENT).toEqual({ CREATED: COMMENTS });
        expect(dry.counts.PROJECT).toEqual({ CREATED: 1 });
        expect(dry.refused).toEqual({ TITLE_MISSING: REFUSED });
        expect(dry.notes.PARENT_NOT_FOUND).toBe(1);
        expect(dry.keys).toEqual({ kept: BIG - REFUSED, renumbered: 0 });
        expect(dry.blocking).toBe(0);
        // Nothing is written by a dry run, and the file is gone: the staged copy is what the import reads.
        expect(await prisma.project.count({ where: { tenantId: ws.tenantId, keyPrefix: 'BIG' } })).toBe(0);
        expect((await prisma.workImport.findUniqueOrThrow({ where: { id: big.id }, select: { csvFileId: true } })).csvFileId).toBeNull();
        expect(await prisma.importStagedEntity.count({ where: { workImportId: big.id } })).toBe(BIG);
    }, scaled());

    it('one import at a time: a second dry run waits while the first imports (decision 740)', async () => {
        big = await startImport(ws.owner, big.id, big.version);
        expect(big.status).toBe('IMPORTING');
        const other = await createCsvImport(ws.owner, stream('Title\nx\n'), { fileName: 'other.csv' });
        const mapped = await setImportMapping(ws.owner, other.id, mappingFor({ kind: 'existing', projectId: ws.projectId }, [{ target: 'title' }]), other.version);
        expect(await reason(requestDryRun(ws.owner, mapped.id, mapped.version))).toBe('409 IMPORT_IN_PROGRESS');
        await cancelImport(ws.owner, mapped.id, mapped.version);
    });

    it('stopped between chunks, resumed, writes every row once', async () => {
        big = await runChunks(big.id, 2);
        expect(big.status).toBe('IMPORTING');
        big = await stopImport(ws.owner, big.id, big.version);
        // A chunk the stop caught in flight writes nothing.
        const row = await prisma.workImport.findUniqueOrThrow({ where: { id: big.id }, select: { cursorJson: true } });
        const at = (row.cursorJson as { ordinal: number }).ordinal;
        await processImportWrite({ tenantId: ws.tenantId, importId: big.id, ordinal: at });
        expect((await prisma.workImport.findUniqueOrThrow({ where: { id: big.id }, select: { cursorJson: true } })).cursorJson).toEqual(row.cursorJson);
        big = await resumeImport(ws.owner, big.id, big.version);
        expect(big.status).toBe('IMPORTING');
        big = await runChunks(big.id, 3);
    });

    it('a chunk delivered twice writes once: the second finds the chain moved on', async () => {
        // A duplicate of the chunk the chain is at, then the same ordinal again: the second finds the cursor moved and writes nothing.
        const row = await prisma.workImport.findUniqueOrThrow({ where: { id: big.id }, select: { cursorJson: true } });
        const at = (row.cursorJson as { ordinal: number }).ordinal;
        await processImportWrite({ tenantId: ws.tenantId, importId: big.id, ordinal: at });
        const after = (await prisma.workImport.findUniqueOrThrow({ where: { id: big.id }, select: { cursorJson: true } })).cursorJson as { ordinal: number };
        await processImportWrite({ tenantId: ws.tenantId, importId: big.id, ordinal: at });
        expect((await prisma.workImport.findUniqueOrThrow({ where: { id: big.id }, select: { cursorJson: true } })).cursorJson).toEqual(after);
        big = await runChunks(big.id, 3);
    });

    it('closed by its switch, a chunk writes nothing; open again, it goes on, a chunk a job', async () => {
        const row = await prisma.workImport.findUniqueOrThrow({ where: { id: big.id }, select: { cursorJson: true } });
        const at = (row.cursorJson as { ordinal: number }).ordinal;
        const was = process.env.IMPORTS;
        process.env.IMPORTS = '0';
        try {
            expect((await processImportWrite({ tenantId: ws.tenantId, importId: big.id, ordinal: at })).outcome).toBe('skipped');
            expect(await processImportWatchdog({ tenantId: ws.tenantId, now: new Date(Date.now() + 3_600_000) })).toEqual({ restarted: 0 });
        } finally {
            if (was === undefined) delete process.env.IMPORTS;
            else process.env.IMPORTS = was;
        }
        expect((await prisma.workImport.findUniqueOrThrow({ where: { id: big.id }, select: { cursorJson: true } })).cursorJson).toEqual(row.cursorJson);
        big = await runChunks(big.id, 6);
        expect(big.status).toBe('IMPORTING');
    });

    it('completes, and its counts equal the dry run kind by kind, outcome by outcome', async () => {
        big = await runChunks(big.id);
        expect(big.status).toBe('COMPLETED');
        expect(big.outcome!.counts).toEqual(big.dryRun!.counts);
        expect(sameCounts(big.outcome!.counts, big.dryRun!.counts)).toBe(true);
        expect(big.outcome!.refused).toEqual(big.dryRun!.refused);
        const items = await itemsOf(big.project!.id);
        expect(items).toHaveLength(BIG - REFUSED);
        // Keys kept: every item's number is its row's.
        expect(items.every((it) => it.title === `Row ${it.number}`)).toBe(true);
        // In file order, and every key short: planned from the project's last key by
        // ordinal, never appended key after key (which exhausts the key at ~15,000).
        const keys = items.map((i) => i.sortKey);
        expect(keys.every((k, i) => i === 0 || keys[i - 1]! < k)).toBe(true);
        expect(Math.max(...keys.map((k) => k.length))).toBeLessThanOrEqual(6);
        // Parents named by key, except the one the file did not hold.
        const byNumber = new Map(items.map((i) => [i.number, i]));
        expect(byNumber.get(20)!.parentId).toBe(byNumber.get(19)!.id);
        expect(byNumber.get(7)!.parentId).toBeNull();
        const comments = await prisma.comment.count({ where: { tenantId: ws.tenantId, workItem: { projectId: big.project!.id }, deletedAt: null } });
        expect(comments).toBe(COMMENTS);
    }, scaled());

    it('the arrival row: an imported done item is no completion, a change in Islestone is', async () => {
        const items = await itemsOf(big.project!.id);
        const done = items.filter((i) => i.stateCategory === 'DONE');
        expect(done.length).toBeGreaterThan(BIG * 0.3);
        const window = { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000), asOf: new Date() };
        const scope = { visibility: { kind: 'ALL' as const }, projectIds: [big.project!.id], teamIds: null, cycle: null, milestone: null, itemIds: null };
        const counts = await runInTenantContext(ws.owner, (db) => WorkItemTransitionRepository.windowCounts(db, ws.owner, scope, { ...window, asOf: new Date() }));
        expect(counts).toEqual({ done: 0, created: 0 });
        // Reopened and done again in Islestone: one completion, no lead time (it arrived; it was never created here).
        const one = done[0]!;
        const reopened = await setWorkItemState(ws.owner, one.id, { stateId: ws.states.Todo!.id }, one.version);
        await setWorkItemState(ws.owner, one.id, { stateId: ws.states.Done!.id }, reopened.version);
        const after = await runInTenantContext(ws.owner, (db) => WorkItemTransitionRepository.windowCounts(db, ws.owner, scope, { ...window, asOf: new Date() }));
        expect(after.done).toBe(1);
        const durations = await runInTenantContext(ws.owner, (db) => WorkItemTransitionRepository.completionDurations(db, ws.owner, scope, { ...window, asOf: new Date() }, 10));
        expect(durations).toHaveLength(1);
        expect(durations[0]!.createdAt).toBeNull();
    }, scaled());

    it('import again with the same file changes nothing', async () => {
        const again = await checked(csvOf(bigRows()), bigMapping(), { previousImportId: big.id });
        expect(again.previousImportId).toBe(big.id);
        expect(again.dryRun!.counts.WORK_ITEM).toEqual({ UNCHANGED: BIG - REFUSED, REFUSED });
        expect(again.dryRun!.counts.COMMENT).toEqual({ UNCHANGED: COMMENTS });
        expect(again.dryRun!.counts.PROJECT).toEqual({ UNCHANGED: 1 });
        let run = await startImport(ws.owner, again.id, again.version);
        run = await runChunks(run.id);
        expect(run.status).toBe('COMPLETED');
        expect(run.outcome!.counts).toEqual(again.dryRun!.counts);
        expect(await itemsOf(big.project!.id)).toHaveLength(BIG - REFUSED);
    }, scaled());

    it('the watchdog starts a stalled chain again; the staged purge removes a finished import\'s staged copy', async () => {
        let imp = await checked(csvOf([['Summary'], ['Stalled one']]), mappingFor({ kind: 'new', teamId: ws.teamId, name: 'Stalled', keyPrefix: 'STL' }, [{ target: 'title' }]));
        imp = await startImport(ws.owner, imp.id, imp.version);
        await prisma.workImport.update({ where: { id: imp.id }, data: { progressedAt: new Date(Date.now() - 3_600_000) } });
        enqueued.length = 0;
        expect(await processImportWatchdog({ tenantId: ws.tenantId })).toEqual({ restarted: 1 });
        expect(enqueued).toEqual([{ name: 'import-write', data: { tenantId: ws.tenantId, importId: imp.id, ordinal: -1 } }]);
        imp = await runChunks(imp.id);
        expect(imp.status).toBe('COMPLETED');

        const later = new Date(Date.now() + 31 * 86_400_000);
        const purge = await processImportStagedPurge({ tenantId: ws.tenantId, now: later });
        expect(purge.purged).toBeGreaterThanOrEqual(3);
        expect(await prisma.importStagedEntity.count({ where: { workImportId: { in: [big.id, imp.id] } } })).toBe(0);
        expect((await prisma.workImport.findUniqueOrThrow({ where: { id: big.id }, select: { stagedPurgedAt: true } })).stagedPurgedAt).not.toBeNull();
        // The record of what it wrote stays: "Import again" and "Undo import" read it.
        expect(await prisma.importedEntity.count({ where: { firstImportId: big.id, entityKind: 'WORK_ITEM' } })).toBe(BIG - REFUSED);
    }, scaled());

    // ── A small file: changes, keys, people, undo, restore, the importer gone ─

    it('a changed file updates rows nobody touched, keeps an edited one, and creates the new', async () => {
        const rows = [
            ['Issue key', 'Summary', 'Status'],
            ['SML-1', 'First', 'Todo'],
            ['SML-2', 'Second', 'Todo'],
            ['SML-3', 'Third', 'Todo'],
        ];
        const mapping = mappingFor({ kind: 'new', teamId: ws.teamId, name: 'Small', keyPrefix: 'SML' }, [{ target: 'sourceKey' }, { target: 'title' }, { target: 'status' }]);
        let first = await checked(csvOf(rows), mapping);
        first = await runChunks((await startImport(ws.owner, first.id, first.version)).id);
        expect(first.outcome!.counts.WORK_ITEM).toEqual({ CREATED: 3 });
        const items = await itemsOf(first.project!.id);
        // Someone edits SML-2 in Islestone.
        await updateWorkItem(ws.owner, items[1]!.id, { title: 'Second, edited here' }, items[1]!.version);

        const changed = [
            ['Issue key', 'Summary', 'Status'],
            ['SML-1', 'First, changed in the file', 'Todo'],
            ['SML-2', 'Second, changed in the file', 'Todo'],
            ['SML-3', 'Third', 'Todo'],
            ['SML-4', 'Fourth', 'Todo'],
        ];
        const second = await checked(csvOf(changed), mapping, { previousImportId: first.id });
        expect(second.dryRun!.counts.WORK_ITEM).toEqual({ UPDATED: 1, KEPT_EDITED: 1, UNCHANGED: 1, CREATED: 1 });
        const done = await runChunks((await startImport(ws.owner, second.id, second.version)).id);
        expect(done.outcome!.counts).toEqual(second.dryRun!.counts);
        const now = await itemsOf(first.project!.id);
        expect(now.map((i) => [i.number, i.title])).toEqual([
            [1, 'First, changed in the file'],
            [2, 'Second, edited here'],
            [3, 'Third'],
            [4, 'Fourth'],
        ]);

        // Undo the second import: it created SML-4 and nobody changed it since; it deletes that alone.
        const undone = await undoImport(ws.owner, done.id, { confirmation: 'SML' }, done.version);
        expect(undone.status).toBe('UNDOING');
        expect(await reason(undoImport(ws.owner, first.id, { confirmation: 'NOPE' }, first.version))).toMatch(/^(400 CONFIRMATION_MISMATCH|409 IMPORT_IN_PROGRESS)$/);
        await processImportUndo({ tenantId: ws.tenantId, importId: done.id });
        expect((await getWorkImport(ws.owner, done.id)).status).toBe('UNDONE');
        expect((await itemsOf(first.project!.id)).map((i) => i.number)).toEqual([1, 2, 3]);

        // Undo the first: SML-2 was edited here, so it stays; SML-1 was changed by an import, not a person, so it goes; the project stays (it holds SML-2).
        const firstNow = await getWorkImport(ws.owner, first.id);
        await undoImport(ws.owner, first.id, { confirmation: 'SML' }, firstNow.version);
        await processImportUndo({ tenantId: ws.tenantId, importId: first.id });
        const left = await itemsOf(first.project!.id);
        expect(left.map((i) => i.number)).toEqual([2]);

        // Import again: what an undo removed comes back, restored under its own key.
        const again = await checked(csvOf(rows), mapping, { previousImportId: first.id });
        expect(again.dryRun!.counts.WORK_ITEM).toEqual(expect.objectContaining({ RESTORED: 2 }));
        const restored = await runChunks((await startImport(ws.owner, again.id, again.version)).id);
        expect(restored.outcome!.counts).toEqual(again.dryRun!.counts);
        expect((await itemsOf(first.project!.id)).map((i) => i.number)).toEqual([1, 2, 3]);
    });

    it('into an existing project, the file\'s keys take new numbers', async () => {
        const rows = [
            ['Issue key', 'Summary'],
            ['OLD-5', 'Five'],
            ['OLD-6', 'Six'],
        ];
        let imp = await checked(csvOf(rows), mappingFor({ kind: 'existing', projectId: ws.projectId }, [{ target: 'sourceKey' }, { target: 'title' }]));
        expect(imp.dryRun!.keys).toEqual({ kept: 0, renumbered: 0 });
        imp = await runChunks((await startImport(ws.owner, imp.id, imp.version)).id);
        expect(imp.outcome!.counts.WORK_ITEM).toEqual({ CREATED: 2 });
        const items = await itemsOf(ws.projectId);
        expect(items.map((i) => i.title)).toEqual(['Five', 'Six']);
        expect(items.map((i) => i.number)).toEqual([1, 2]);
    });

    it('people: an address is a suggestion until confirmed; the importer gone stops the chain', async () => {
        const memberEmail = (await prisma.user.findUniqueOrThrow({ where: { id: ws.memberUserId }, select: { email: true } })).email;
        const rows = [
            ['Summary', 'Assignee'],
            ['For the member', memberEmail!],
            ['For a stranger', 'stranger@example.invalid'],
        ];
        const mapping = mappingFor({ kind: 'existing', projectId: ws.projectId }, [{ target: 'title' }, { target: 'assignee' }]);
        let imp = await checked(csvOf(rows), mapping);
        const people = await listImportPeople(ws.owner, imp.id);
        expect(people.map((p) => [p.name, p.suggestedUserId, p.decided])).toEqual(
            expect.arrayContaining([
                [memberEmail, ws.memberUserId, false],
                ['stranger@example.invalid', null, false],
            ]),
        );
        expect(await reason(startImport(ws.owner, imp.id, imp.version))).toBe('409 PEOPLE_UNDECIDED');
        imp = await setImportPeople(ws.owner, imp.id, people.map((p) => ({ sourceUserId: p.sourceUserId, userId: p.suggestedUserId })), imp.version);
        expect(imp.status).toBe('MAPPING');
        imp = await requestDryRun(ws.owner, imp.id, imp.version);
        await processImportDryRun({ tenantId: ws.tenantId, importId: imp.id });
        imp = await getWorkImport(ws.owner, imp.id);
        imp = await startImport(ws.owner, imp.id, imp.version);

        // Two admins, so the one who leaves is not the last.
        const other = await prisma.user.create({ data: { email: `admin2-${TAG}@example.test`, name: 'Bo Admin' } });
        await prisma.tenantMembership.create({ data: { tenantId: ws.tenantId, userId: other.id, role: 'ADMIN' } });
        const adminUser = await prisma.user.create({ data: { email: `admin-${TAG}@example.test`, name: 'Ada Admin' } });
        const adminMembership = await prisma.tenantMembership.create({ data: { tenantId: ws.tenantId, userId: adminUser.id, role: 'ADMIN' } });
        const admin = makeRequestContext('ADMIN', { tenantId: ws.tenantId, userId: adminUser.id, tenantSlug: TAG, requestId: `${TAG}-a` });
        const viaAdmin = await createCsvImport(admin, stream(csvOf(rows)), { fileName: 'admin.csv' });
        expect(viaAdmin.status).toBe('MAPPING');
        // The owner's import completes, the member assigned as confirmed.
        imp = await runChunks(imp.id);
        expect(imp.status).toBe('COMPLETED');
        const assigned = await prisma.workItem.findFirstOrThrow({ where: { tenantId: ws.tenantId, title: 'For the member' }, select: { assigneeId: true } });
        expect(assigned.assigneeId).toBe(ws.memberUserId);

        // An import the admin starts, then the admin is removed: IMPORTER_GONE.
        let adminImp = await setImportMapping(admin, viaAdmin.id, mappingFor({ kind: 'existing', projectId: ws.projectId }, [{ target: 'title' }, { target: 'ignore' }]), viaAdmin.version);
        adminImp = await requestDryRun(admin, adminImp.id, adminImp.version);
        await processImportDryRun({ tenantId: ws.tenantId, importId: adminImp.id });
        adminImp = await getWorkImport(admin, adminImp.id);
        adminImp = await startImport(admin, adminImp.id, adminImp.version);
        await removeTenantMember(ws.owner, { membershipId: adminMembership.id });
        const gone = await runChunks(adminImp.id);
        expect(gone.status).toBe('FAILED');
        expect(gone.failureCode).toBe('IMPORTER_GONE');
    });

    it('keeps the audit chain whole', async () => {
        const report = await verifyAuditChain(ws.tenantId);
        expect(report.valid).toBe(true);
    });
});
