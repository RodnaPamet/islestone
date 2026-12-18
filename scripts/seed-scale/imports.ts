/**
 * The scale seed's imports (sub-phase 5.5a; owner decision 776;
 * docs/porting/maps/5.5.md, "Performance"), so the import's own reads meet a
 * workspace that has imported before, and its walks read a page among
 * thousands of rows of their own kind rather than a table they hold whole:
 *
 *   - Three completed CSV imports, A, B and C, each of one whole project of
 *     the workspace (the last projects with items, never the first: the
 *     measured project, and the sibling's timeline project), as if the
 *     import had made the project with the file's key prefix and its keys
 *     (1,000 items each at 10k): an `ImportedEntity` per item (live or
 *     deleted since), its project, the team's labels and a quarter of its
 *     items' comments; about one item in ten edited since (its imported
 *     version one below its version, so "Import again" would keep it). A was
 *     imported again later ("Import again", `previousImportId`), so its rows
 *     name the second import as their last. A's and B's staged copies have
 *     been purged (ended over 30 days ago); C ended five days ago and keeps
 *     its staged copy (its rows written, about one in a hundred refused).
 *   - `IMPORT_SEED.changesPerItem` imported changes on each item of A, B and C
 *     (about 9,000 a 10k workspace), dated in the year before its import. A
 *     CSV file gives none; these stand for the history a Jira or Linear import
 *     (5.5b, 5.5c) brings, so the Activity's read of an item's changes meets
 *     a table of real size.
 *   - One import stopped half way (D): its staged copy holds twice the rows
 *     it has written (the written half on the items of a fourth project, the
 *     rest planned, about one in a hundred refused by the plan), its cursor at
 *     the half. It is STOPPED, not IMPORTING, so it never holds the
 *     workspace's one import in progress (decision 740) from the perf suite's
 *     own imports.
 *   - Each import's people: ten source people, most matched by address and
 *     decided, the rest Nobody.
 *
 * About 6,000 imported entities, 9,000 imported changes and 2,000 staged rows
 * per 10k workspace: enough that a plan reading an import's rows whole, or a
 * workspace's imported entities whole, shows in its buffers, and modest
 * beside the workspace's items. Every encrypted column is written with the
 * workspace's key by the real field-encryption function, in the shape its
 * reader parses (the scope, the mapping, a staged row's cells, a change), so
 * the import's page and the imported changes read through their routes.
 *
 * Written as the database superuser in bulk, after the items: no audit
 * entry, no transition row (the record keeps the seed's history; no seeded
 * item has an import's arrival row), no change notice.
 *
 * Written fresh for Islestone.
 */
import { createHash } from 'node:crypto';

import type { Prisma, PrismaClient } from '@prisma/client';

import { sourcePersonId } from '../../src/lib/import/csv-mapping';
import { encryptWithKey, hashForLookup } from '../../src/lib/security/encryption';
import { getTenantDek } from '../../src/lib/security/tenant-key-manager';

import { stream } from './random';
import type { SeedEnv, SeedProject, SeedWorkspace } from './workspace';
import { DAY_MS } from './workspace';

export const IMPORT_SEED = {
    /** Imported changes per item of the completed imports (0 to 6, mean 3). */
    changesPerItem: 3,
    /** The share of an imported item's comments recorded as imported. */
    commentShare: 0.25,
    /** The share of imported items edited in Islestone since (with a version above 1). */
    editedShare: 0.1,
    /** One staged row in this many refused (C's written rows, D's planned ones). */
    refusedEvery: 100,
    /** Source people per import. */
    people: 10,
} as const;

/** The seeded imports of a workspace, by the role each plays (verify.ts and the perf suite find them by these). */
export const SEEDED_IMPORTS = {
    /** A, completed 120 days ago; its rows' last import is A again. */
    first: { file: 'A', daysAgo: 120 },
    /** B, completed 75 days ago. */
    second: { file: 'B', daysAgo: 75 },
    /** A again, completed 45 days ago (`previousImportId` the first). */
    again: { file: 'A', daysAgo: 45 },
    /** C, completed 5 days ago, its staged copy kept. */
    recent: { file: 'C', daysAgo: 5 },
    /** D, stopped half way 2 days ago. */
    stopped: { file: 'D', daysAgo: 2 },
} as const;

const BATCH = 5_000;
const HEADERS = ['Issue key', 'Summary', 'Status', 'Description', 'Comment'];
const STATUSES = ['To Do', 'In Progress', 'Done'];
const CHANGE_FIELDS: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['status', STATUSES],
    ['priority', ['Low', 'Medium', 'High']],
    ['assignee', ['Ana Petrova', 'Ivan Georgiev', 'Maria Dimitrova', '']],
    ['labels', ['backend', 'frontend', 'ops']],
];

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** A seeded file's identity: the SHA-256 a CSV import keys its source on. */
export function seededImportSource(slug: string, file: string): string {
    return sha256(`seed-import:${slug}:${file}`);
}

export interface ImportSeedCounts {
    imports: number;
    entities: number;
    changes: number;
    staged: number;
}

interface ItemRow {
    id: string;
    number: number;
    version: number;
}

/** The projects the imports write: the last ones with items, the first project kept out while another exists. */
function importProjects(ws: SeedWorkspace): SeedProject[] {
    const withItems = ws.projects.filter((p) => p.size > 0);
    const notFirst = withItems.filter((p) => p !== ws.projects[0]);
    const ordered = [...(notFirst.length > 0 ? notFirst : withItems)].reverse();
    // Four roles (A, B, C, D); a small shape with fewer projects takes them in turn.
    return [0, 1, 2, 3].map((k) => ordered[k % ordered.length]!);
}

export async function seedImports(env: SeedEnv, bulk: PrismaClient, ws: SeedWorkspace): Promise<ImportSeedCounts> {
    const rng = stream(env.seed, `${ws.slug}:imports`);
    const dek = await getTenantDek(ws.tenantId);
    const enc = (value: unknown) => encryptWithKey(dek, typeof value === 'string' ? value : JSON.stringify(value));
    const owner = ws.owner.userId;
    const [projectA, projectB, projectC, projectD] = importProjects(ws);
    const typeId = ws.typeIds[0]!;
    // A label is recorded once per folded name (an import's `label:<name>` identity), whatever team holds it.
    const labelRows = await bulk.$queryRaw<Array<{ id: string; name: string }>>`
        SELECT "id", "name" FROM "Label" WHERE "tenantId" = ${ws.tenantId} AND "deletionStartedAt" IS NULL ORDER BY "id"`;
    const labels = [...new Map(labelRows.map((l) => [l.name.trim().toLowerCase(), l])).values()];
    const at = (daysAgo: number, minutes = 0) => new Date(env.anchor.getTime() - daysAgo * DAY_MS + minutes * 60_000);

    const itemsOf = (projectId: string) =>
        bulk.$queryRaw<ItemRow[]>`SELECT "id", "number", "version" FROM "WorkItem" WHERE "tenantId" = ${ws.tenantId} AND "projectId" = ${projectId} ORDER BY "number"`;
    const commentsOf = (itemIds: readonly string[]) =>
        bulk.$queryRaw<Array<{ id: string; workItemId: string }>>`
            SELECT "id", "workItemId" FROM "Comment" WHERE "tenantId" = ${ws.tenantId} AND "workItemId" = ANY(${[...itemIds]}::text[]) ORDER BY "id"`;

    let entities = 0;
    let changes = 0;
    let staged = 0;
    let entityRows: Prisma.ImportedEntityCreateManyInput[] = [];
    let changeRows: Prisma.ImportedChangeCreateManyInput[] = [];
    let stagedRows: Prisma.ImportStagedEntityCreateManyInput[] = [];
    const flush = async (force: boolean) => {
        if (entityRows.length >= BATCH || (force && entityRows.length > 0)) {
            await bulk.importedEntity.createMany({ data: entityRows });
            entities += entityRows.length;
            entityRows = [];
        }
        if (changeRows.length >= BATCH || (force && changeRows.length > 0)) {
            await bulk.importedChange.createMany({ data: changeRows });
            changes += changeRows.length;
            changeRows = [];
        }
        if (stagedRows.length >= BATCH || (force && stagedRows.length > 0)) {
            await bulk.importStagedEntity.createMany({ data: stagedRows });
            staged += stagedRows.length;
            stagedRows = [];
        }
    };

    const cellsOf = (keyPrefix: string, n: number, line: number, refused: boolean): string[] => [
        `${keyPrefix}-${n}`,
        refused ? '' : `Imported row ${line}`,
        STATUSES[n % STATUSES.length]!,
        `From the seeded export, row ${line}.`,
        n % 4 === 0 ? `${at(200).toISOString()};person ${n % IMPORT_SEED.people};Seen in the export` : '',
    ];
    const scopeOf = (file: string, rows: number, keyPrefix: string) => ({
        kind: 'csv',
        version: 1,
        fileName: `seed-export-${file}.csv`,
        sha256: seededImportSource(ws.slug, file),
        shape: { encoding: 'utf-8', encodingCertain: true, bomLength: 0, delimiter: ',', headers: HEADERS, rowCount: rows, bytes: rows * 96 },
        sample: [1, 2, 3, 4, 5].map((n) => cellsOf(keyPrefix, n, n + 1, false)),
        columnValues: { '2': STATUSES },
        found: { statuses: STATUSES.map((s) => s.toLowerCase()), types: [], priorities: [] },
    });
    const mappingOf = (project: SeedProject) => ({
        version: 1,
        target: { kind: 'new', teamId: project.teamId, name: `Imported ${project.keyPrefix}`, keyPrefix: project.keyPrefix },
        columns: [{ target: 'sourceKey' }, { target: 'title' }, { target: 'status' }, { target: 'description' }, { target: 'comment' }],
        statuses: {},
        types: {},
        defaultTypeId: typeId,
        priorities: {},
        defaults: {},
    });
    const countsOf = (written: number, refused: number, comments: number) => ({
        counts: { PROJECT: { CREATED: 1 }, LABEL: { CREATED: labels.length }, WORK_ITEM: { CREATED: written, ...(refused > 0 ? { REFUSED: refused } : {}) }, COMMENT: { CREATED: comments } },
        refused: refused > 0 ? { TITLE_MISSING: refused } : {},
    });

    /** The import's row and its people; the counts come from what it wrote. */
    const writeImport = async (data: {
        id: string;
        file: string;
        project: SeedProject;
        status: 'COMPLETED' | 'STOPPED';
        daysAgo: number;
        rows: number;
        written: number;
        refused: number;
        comments: number;
        cursorOrdinal: number;
        stagedPurged: boolean;
        previousImportId?: string;
    }) => {
        const created = at(data.daysAgo, -90);
        const completed = data.status === 'COMPLETED' ? at(data.daysAgo) : null;
        const dry = { ...countsOf(data.written + (data.rows - data.written - data.refused), data.refused, data.comments), notes: {}, keys: { kept: data.rows - data.refused, renumbered: 0 }, rows: data.rows, blocking: 0 };
        await bulk.workImport.create({
            data: {
                id: data.id,
                tenantId: ws.tenantId,
                sourceKind: 'CSV',
                status: data.status,
                sourceWorkspaceId: seededImportSource(ws.slug, data.file),
                scopeEncrypted: enc(scopeOf(data.file, data.rows, data.project.keyPrefix)),
                mappingEncrypted: enc(mappingOf(data.project)),
                dryRunCountsJson: dry,
                outcomeCountsJson: { ...countsOf(data.written, data.status === 'COMPLETED' ? data.refused : 0, data.comments), peopleGone: 0 },
                cursorJson: { phase: data.status === 'COMPLETED' ? 'done' : 'items', ordinal: data.cursorOrdinal, projectId: data.project.id, sortBase: null },
                stagedCount: data.rows,
                startedByUserId: owner,
                actingUserId: owner,
                stoppedByUserId: data.status === 'STOPPED' ? owner : null,
                checkedAt: new Date(created.getTime() + 10 * 60_000),
                importStartedAt: new Date(created.getTime() + 20 * 60_000),
                progressedAt: completed ?? at(data.daysAgo),
                completedAt: completed,
                stagedPurgedAt: data.stagedPurged ? at(data.daysAgo - 31) : null,
                previousImportId: data.previousImportId ?? null,
                version: data.status === 'COMPLETED' ? 6 : 7,
                createdAt: created,
                updatedAt: completed ?? at(data.daysAgo),
            },
        });
        const writers = ws.writers.length > 0 ? ws.writers : ws.members;
        await bulk.importPersonMatch.createMany({
            data: Array.from({ length: IMPORT_SEED.people }, (_, k) => {
                const member = writers[k % writers.length]!;
                const matched = k < IMPORT_SEED.people - 2;
                return {
                    tenantId: ws.tenantId,
                    workImportId: data.id,
                    sourceUserId: sourcePersonId(`person ${k}`)!,
                    displayNameEncrypted: enc(`Person ${k}`),
                    sourceEmailHash: matched ? hashForLookup(member.email) : null,
                    basis: matched ? ('EMAIL' as const) : ('NOBODY' as const),
                    matchedUserId: matched ? member.userId : null,
                    decidedByUserId: owner,
                };
            }),
        });
    };

    /** An item's, its project's, its labels' and a share of its comments' records, and its changes. */
    const recordItems = async (opts: { importId: string; lastImportId: string; file: string; project: SeedProject; items: ItemRow[]; daysAgo: number; withChanges: boolean }) => {
        const source = seededImportSource(ws.slug, opts.file);
        const base = { tenantId: ws.tenantId, sourceKind: 'CSV' as const, sourceWorkspaceId: source, firstImportId: opts.importId, lastImportId: opts.lastImportId, createdAt: at(opts.daysAgo) };
        entityRows.push({ ...base, entityKind: 'PROJECT', sourceEntityId: 'project', islestoneId: opts.project.id, contentHash: sha256('project') });
        for (const l of labels) entityRows.push({ ...base, entityKind: 'LABEL', sourceEntityId: `label:${l.name.trim().toLowerCase()}`.slice(0, 512), islestoneId: l.id, contentHash: sha256(l.name) });
        const comments = await commentsOf(opts.items.map((i) => i.id));
        const byItem = new Map<string, string[]>();
        for (const c of comments) byItem.set(c.workItemId, [...(byItem.get(c.workItemId) ?? []), c.id]);
        let recordedComments = 0;
        for (const item of opts.items) {
            const key = `${opts.project.keyPrefix}-${item.number}`;
            const rowId = `key:${key}`;
            const edited = item.version > 1 && rng.chance(IMPORT_SEED.editedShare);
            entityRows.push({
                ...base,
                entityKind: 'WORK_ITEM',
                sourceEntityId: rowId,
                sourceKey: key,
                islestoneId: item.id,
                importedVersion: edited ? item.version - 1 : item.version,
                contentHash: sha256(`${source}:${rowId}`),
            });
            for (const commentId of byItem.get(item.id) ?? []) {
                if (!rng.chance(IMPORT_SEED.commentShare)) continue;
                const h = sha256(`${rowId}:${commentId}`).slice(0, 32);
                entityRows.push({ ...base, entityKind: 'COMMENT', sourceEntityId: `${rowId}#${h}`, islestoneId: commentId, contentHash: sha256(h) });
                recordedComments++;
            }
            if (opts.withChanges) {
                const n = rng.int(0, IMPORT_SEED.changesPerItem * 2);
                let when = at(opts.daysAgo + 365).getTime();
                for (let o = 0; o < n; o++) {
                    when += rng.int(1, 60) * DAY_MS + rng.int(0, 1_439) * 60_000;
                    const [field, values] = rng.pick(CHANGE_FIELDS);
                    changeRows.push({
                        tenantId: ws.tenantId,
                        workItemId: item.id,
                        workImportId: opts.importId,
                        occurredAt: new Date(Math.min(when, at(opts.daysAgo, -120).getTime())),
                        ordinal: o,
                        changeEncrypted: enc({ who: `Person ${rng.int(0, IMPORT_SEED.people - 1)}`, field, from: rng.pick(values) || null, to: rng.pick(values) || null }),
                    });
                }
            }
            await flush(false);
        }
        return recordedComments;
    };

    /** The staged rows of a file of `items` (and the refused rows between them): `written` of them with their outcomes. */
    const stageFile = (importId: string, project: SeedProject, items: ItemRow[], writtenItems: number) => {
        let ordinal = 0;
        let refused = 0;
        let refusedWritten = 0;
        items.forEach((item, k) => {
            const isWritten = k < writtenItems;
            if (ordinal > 0 && ordinal % IMPORT_SEED.refusedEvery === 0) {
                const line = ordinal + 2;
                stagedRows.push({
                    tenantId: ws.tenantId,
                    workImportId: importId,
                    ordinal,
                    entityKind: 'WORK_ITEM',
                    sourceEntityId: `row:${sha256(`${importId}:${line}`)}`,
                    payloadEncrypted: enc({ line, cells: cellsOf(project.keyPrefix, 900_000 + ordinal, line, true) }),
                    contentHash: sha256(`${importId}:refused:${line}`),
                    outcome: isWritten ? 'REFUSED' : null,
                    outcomeCode: 'TITLE_MISSING',
                });
                refused++;
                if (isWritten) refusedWritten++;
                ordinal++;
            }
            const line = ordinal + 2;
            const key = `${project.keyPrefix}-${item.number}`;
            stagedRows.push({
                tenantId: ws.tenantId,
                workImportId: importId,
                ordinal,
                entityKind: 'WORK_ITEM',
                sourceEntityId: `key:${key}`,
                payloadEncrypted: enc({ line, cells: cellsOf(project.keyPrefix, item.number, line, false) }),
                contentHash: sha256(`${importId}:${key}`),
                outcome: isWritten ? 'CREATED' : null,
                outcomeCode: null,
            });
            ordinal++;
        });
        return { rows: ordinal, refused, refusedWritten };
    };

    const ids = { first: rng.id(), second: rng.id(), again: rng.id(), recent: rng.id(), stopped: rng.id() };
    let imports = 0;

    // A, then A again: the first import's rows name the second as their last.
    const itemsA = await itemsOf(projectA.id);
    const commentsA = await recordItems({ importId: ids.first, lastImportId: ids.again, file: 'A', project: projectA, items: itemsA, daysAgo: SEEDED_IMPORTS.first.daysAgo, withChanges: true });
    await writeImport({ id: ids.first, file: 'A', project: projectA, status: 'COMPLETED', daysAgo: SEEDED_IMPORTS.first.daysAgo, rows: itemsA.length, written: itemsA.length, refused: 0, comments: commentsA, cursorOrdinal: itemsA.length, stagedPurged: true });
    await writeImport({
        id: ids.again,
        file: 'A',
        project: projectA,
        status: 'COMPLETED',
        daysAgo: SEEDED_IMPORTS.again.daysAgo,
        rows: itemsA.length,
        written: itemsA.length,
        refused: 0,
        comments: commentsA,
        cursorOrdinal: itemsA.length,
        stagedPurged: true,
        previousImportId: ids.first,
    });
    imports += 2;

    const itemsB = await itemsOf(projectB.id);
    const commentsB = await recordItems({ importId: ids.second, lastImportId: ids.second, file: 'B', project: projectB, items: itemsB, daysAgo: SEEDED_IMPORTS.second.daysAgo, withChanges: true });
    await writeImport({ id: ids.second, file: 'B', project: projectB, status: 'COMPLETED', daysAgo: SEEDED_IMPORTS.second.daysAgo, rows: itemsB.length, written: itemsB.length, refused: 0, comments: commentsB, cursorOrdinal: itemsB.length, stagedPurged: true });
    imports++;

    // C keeps its staged copy: every row written, about one in a hundred refused.
    const itemsC = await itemsOf(projectC.id);
    const commentsC = await recordItems({ importId: ids.recent, lastImportId: ids.recent, file: 'C', project: projectC, items: itemsC, daysAgo: SEEDED_IMPORTS.recent.daysAgo, withChanges: true });
    const fileC = stageFile(ids.recent, projectC, itemsC, itemsC.length);
    await writeImport({ id: ids.recent, file: 'C', project: projectC, status: 'COMPLETED', daysAgo: SEEDED_IMPORTS.recent.daysAgo, rows: fileC.rows, written: itemsC.length, refused: fileC.refused, comments: commentsC, cursorOrdinal: fileC.rows, stagedPurged: false });
    imports++;

    // D stopped half way: the first half of its project's items written, the rest planned.
    const itemsD = await itemsOf(projectD.id);
    const writtenD = Math.floor(itemsD.length / 2);
    const commentsD = await recordItems({ importId: ids.stopped, lastImportId: ids.stopped, file: 'D', project: projectD, items: itemsD.slice(0, writtenD), daysAgo: SEEDED_IMPORTS.stopped.daysAgo, withChanges: false });
    const fileD = stageFile(ids.stopped, projectD, itemsD, writtenD);
    const cursorD = writtenD + fileD.refusedWritten;
    await writeImport({ id: ids.stopped, file: 'D', project: projectD, status: 'STOPPED', daysAgo: SEEDED_IMPORTS.stopped.daysAgo, rows: fileD.rows, written: writtenD, refused: fileD.refused, comments: commentsD, cursorOrdinal: cursorD, stagedPurged: false });
    imports++;

    await flush(true);
    env.log(`${ws.slug}: ${imports} imports, ${entities} imported entities, ${changes} imported changes, ${staged} staged rows`);
    return { imports, entities, changes, staged };
}

/** What a workspace's imports must hold after the seed (checked on every run, `verify.ts`). */
export function importExpectations() {
    return { imports: Object.keys(SEEDED_IMPORTS).length, completed: 4, stopped: 1 };
}
