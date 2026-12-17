/**
 * The import's jobs (sub-phase 5.5a; docs/imports.md, "The dry run", "The
 * import", "Undo"; docs/porting/maps/5.5.md, "Jobs"; owner decisions 730,
 * 731, 733, 735 and 740).
 *
 *   - `import-dry-run`: reads the file once into the encrypted staged copy
 *     (then deletes it), plans every row against the mapping and what this
 *     source already wrote (`ImportedEntity`), and writes nothing of the
 *     workspace but the staged rows and the counts (rule 2).
 *   - `import-write`: one chunk (the project, then at most 100 items or 30
 *     seconds) in one transaction in the project's write queue, the graph
 *     lock first (rule 6), `app.import_id` set so the transition trigger
 *     marks each insert row as an arrival (rule 7, decision 730); each
 *     written thing recorded in `ImportedEntity` in the same transaction
 *     (rule 5); then the next chunk. The outcome counts equal the dry run's
 *     (rule 3).
 *   - `import-undo`: the import's created items soft-deleted as one group,
 *     kept where someone changed them (decision 733).
 *   - `import-watchdog`, `import-staged-purge`: the chain's restart and the
 *     staged copy's 30 days.
 *
 * Every job acts as the person who last started the import, re-resolved
 * each time (`resolveMemberContext`); a person gone or without the keys
 * stops it `FAILED` (`IMPORTER_GONE`, `IMPORTER_REFUSED`), never a fall back
 * to the system user (rule 9).
 *
 * Written fresh for Islestone.
 */
import { createHash } from 'node:crypto';

import type { ImportEntityKind, ImportEntityOutcome, WorkImportStatus } from '@prisma/client';

import { buildTenantSystemJobContext, ensureTenantSystemUser, resolveMemberContext } from '../../context-system';
import { logEvent } from '../../events/audit';
import { enqueue } from '../../jobs/queue';
import { importJobId } from '../../jobs/fan-out';
import { createImportEndedNotifications } from '../../notifications/import';
import { importWriteKeysHeld } from '../../policies/import.policies';
import { visibleProjects } from '../../policies/project-visibility';
import {
    ImportedChangeRepository,
    ImportedEntityRepository,
    ImportPersonMatchRepository,
    ImportStagedRepository,
    markTransactionImport,
    WorkImportRepository,
    type ImportedEntityRow,
    type SourceIdentity,
    type WorkImportRow,
} from '../../repositories/ImportRepository';
import { CustomFieldRepository } from '../../repositories/CustomFieldRepository';
import { LabelRepository } from '../../repositories/LabelRepository';
import { MembershipRepository } from '../../repositories/MembershipRepository';
import { ProjectRepository } from '../../repositories/ProjectRepository';
import { TeamRepository } from '../../repositories/TeamRepository';
import { WorkItemRepository } from '../../repositories/WorkItemRepository';
import { WorkItemTypeRepository } from '../../repositories/WorkItemTypeRepository';
import type { RequestContext } from '../../types';
import { keyAt, keyBetween } from '../../domain/fractional-index';
import { loadFieldSets } from '../field-set';
import { itemTextFromInput, NO_MENTIONS } from '../item-text';
import { createImportedProjectInTx, setImportedProjectDeletedInTx } from '../project';
import { inProjectSequenceQueue } from '../project-sequence-queue';
import { createWorkItemInTx, restoreImportedItemsInTx, softDeleteImportedItemsInTx, updateWorkItemInTx } from '../work-item';
import { addCommentInTx } from '../work-item-collab';
import { lockWorkItemGraph } from '../work-item-graph-lock';
import { inWorkItemGraphQueue } from '../work-item-graph-queue';
import {
    csvRowIdentity,
    csvRowPeople,
    csvRowValues,
    orderCsvRows,
    parentNames,
    planCsvRow,
    type CsvRowIdentity,
    type CsvStagedPayload,
    type PlanCustomField,
    type PlannedComment,
    type PlannedItem,
} from './csv-plan';
import type { JiraPlanContext } from './jira-plan';
import { csvFileExists, deleteCsvFile, readCsvRecords } from './csv-source';
import { parseAnyScope, parseCursor, parseOutcome, parseScope, parseTargetMapping, projectEntityIdOf, type CsvScope, type ImportCursor } from './work-import';
import { jiraDryRun, jiraItemAdapter, jiraProjectExtrasInTx, jiraRelationsChunk, jiraAttachmentsChunk, jiraFailureOf } from './jira-run';
import type { JiraMapping } from '@/lib/import/jira-mapping';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { hasAsciiLookalike } from '@/lib/email-lookalike';
import { addCount, countOf, IMPORT_LIMITS, mergeCounts, normaliseCounts, parseCounts, type ImportCounts } from '@/lib/import/counts';
import { foldValue, type CsvMapping } from '@/lib/import/csv-mapping';
import { isImportOpen, isJiraImportOpen } from '@/lib/import/switch';
import { logger } from '@/lib/observability/logger';
import { runJob } from '@/lib/observability/job-runner';
import { hashForLookup } from '@/lib/security/encryption';
import { sanitizePlainText } from '@/lib/security/sanitize';

/** A chunk's transaction: up to 100 creates with their comments (decision 735). */
export const CHUNK_TX = { timeout: 120_000, maxWait: 20_000 };
const STAGE_PAGE = 500;
const PLAN_PAGE = 100;

/** Codes a staged row carries that are notes, not refusals: the row is written without its parent. */
export const PARENT_DROPPED = new Set(['PARENT_NOT_FOUND', 'PARENT_TOO_DEEP', 'PARENT_CYCLE', 'PARENT_REFUSED']);
export const REFUSAL_CODES = new Set([
    'TITLE_MISSING',
    'TITLE_TOO_LONG',
    'DATE_INVALID',
    'ESTIMATE_INVALID',
    'START_AFTER_DUE',
    'VALUE_INVALID',
    'FIELD_SET_UNMET',
    'DUPLICATE_ROW',
    'IMPORT_CSV_ROW_TOO_WIDE',
    'IMPORT_CSV_CELL_TOO_LONG',
    'OUTSIDE_PROJECT',
]);

/** Imports this process is importing at once (decision 740: three in the deployment, which runs one worker). */
const running = new Set<string>();

function sha256(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sourceOf(row: Pick<WorkImportRow, 'sourceKind' | 'sourceWorkspaceId'>): SourceIdentity {
    return { sourceKind: row.sourceKind, sourceWorkspaceId: row.sourceWorkspaceId };
}

// ─── Who acts ──────────────────────────────────────────────────────────────

export async function readImportAsSystem(tenantId: string, importId: string): Promise<WorkImportRow | null> {
    const sys = await buildTenantSystemJobContext({ tenantId, job: 'import' });
    return runInTenantContext(sys, (db) => WorkImportRepository.get(db, sys, importId));
}

/** The person who last started the import, re-resolved (rule 9); null when gone or without the keys, after failing it. */
export async function actingContext(row: WorkImportRow, tenantId: string, job: string, createsProject: boolean): Promise<RequestContext | null> {
    const ctx = await resolveMemberContext({ tenantId, userId: row.actingUserId, job, discriminator: row.id });
    if (!ctx) {
        await failImport(tenantId, row.id, 'IMPORTER_GONE');
        return null;
    }
    const missing = importWriteKeysHeld(ctx, { createsProject, jira: row.sourceKind === 'JIRA' });
    if (missing) {
        await failImport(tenantId, row.id, 'IMPORTER_REFUSED', { missingKey: missing });
        return null;
    }
    return ctx;
}

/**
 * Stop the import `FAILED` with a code (the map's flow 5): written as the
 * workspace's system user (the person may be gone), audited, and the bells
 * after the commit. A dry run that fails leaves an import that may be
 * dry-run again; an import that fails is resumed from its cursor.
 */
export async function failImport(tenantId: string, importId: string, code: string, metadata: Record<string, unknown> = {}): Promise<void> {
    const sys = await buildTenantSystemJobContext({ tenantId, job: 'import-failed' });
    const row = await runInTenantContext(sys, async (db) => {
        const current = await WorkImportRepository.lock(db, sys, importId);
        if (!current) return null;
        const ok = await WorkImportRepository.claim(db, sys, importId, ['CHECKING', 'IMPORTING', 'UNDOING'], { status: 'FAILED', failureCode: code, progressedAt: new Date() }, { bump: true });
        if (!ok) return null;
        await logEvent(db, sys, {
            action: 'WORK_IMPORT_FAILED',
            entityType: 'WorkImport',
            entityId: importId,
            details: `An import stopped: ${code}`,
            detailsJson: { category: 'status_change', entityName: 'WorkImport', fromStatus: current.status, toStatus: 'FAILED', reason: code },
            metadata,
        });
        return current;
    });
    if (!row) return;
    logger.warn('import failed', { component: 'import', code, importId });
    await createImportEndedNotifications(sys, { importId, userIds: [row.startedByUserId, row.actingUserId], outcome: { kind: 'FAILED', code } });
}

export function codeOf(err: unknown): string {
    const reason = (err as { details?: { reason?: unknown } })?.details?.reason;
    if (typeof reason === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(reason)) return reason;
    return 'WRITE_REFUSED';
}

// ─── The plan's catalogue ──────────────────────────────────────────────────

export interface Catalogue {
    pctx: JiraPlanContext;
    teamId: string;
    /** The project the items go into, when it exists. */
    project: { id: string; keyPrefix: string } | null;
    /** For a new project: whether this source's earlier import created it (and whether it is deleted). */
    projectEntity: ImportedEntityRow | null;
    projectDeleted: boolean;
    /** Kept numbers (decision 725): only in a project this source's import creates (or created), with its prefix. */
    keepPrefix: string | null;
    lastNumber: number;
    headerCount: number;
}

export async function loadCatalogue(db: PrismaTx, ctx: RequestContext, row: WorkImportRow, mapping: CsvMapping | JiraMapping, decisions: ReadonlyMap<string, string | null>): Promise<Catalogue> {
    const scope = parseAnyScope(row);
    let teamId: string;
    let project: Catalogue['project'] = null;
    let projectEntity: ImportedEntityRow | null = null;
    let projectDeleted = false;
    let keepPrefix: string | null = null;
    if (mapping.target.kind === 'existing') {
        const p = await ProjectRepository.getVisible(db, ctx, await visibleProjects(ctx, db), mapping.target.projectId);
        if (!p || p.deletedAt) throw Object.assign(new Error('Project not found'), { details: { reason: 'PROJECT_NOT_FOUND' } });
        if (p.archivedAt) throw Object.assign(new Error('Project archived'), { details: { reason: 'PROJECT_ARCHIVED' } });
        teamId = p.teamId;
        project = { id: p.id, keyPrefix: p.keyPrefix };
    } else {
        teamId = mapping.target.teamId;
        [projectEntity] = await ImportedEntityRepository.findMany(db, ctx, sourceOf(row), 'PROJECT', [projectEntityIdOf(row)]);
        if (projectEntity) {
            const p = await ProjectRepository.getAny(db, ctx, projectEntity.islestoneId);
            if (p) {
                project = { id: p.id, keyPrefix: p.keyPrefix };
                projectDeleted = p.deletedAt !== null;
                teamId = p.teamId;
            }
        }
        keepPrefix = project?.keyPrefix ?? mapping.target.keyPrefix;
    }
    const [states, team, types] = await Promise.all([
        TeamRepository.listStates(db, ctx, teamId),
        TeamRepository.getById(db, ctx, teamId),
        WorkItemTypeRepository.list(db, ctx),
    ]);
    const live = states.filter((s) => !s.archivedAt);
    const defaultState = await TeamRepository.defaultState(db, ctx, teamId);
    const estimateUnit = (await TeamRepository.estimateUnitOf(db, ctx, teamId)) ?? null;
    const customFields = new Map<string, PlanCustomField>();
    if (project && mapping.target.kind === 'existing') {
        for (const f of await CustomFieldRepository.listFields(db, ctx, project.id)) {
            customFields.set(f.id, { id: f.id, type: f.type, options: new Map(f.options.filter((o) => !o.archivedAt).map((o) => [foldValue(o.name), o.id])) });
        }
    }
    const typeIds = new Set(types.map((t) => t.id));
    const fieldSets = await loadFieldSets(db, ctx, [...typeIds], project?.id ?? `new-${row.id}`, estimateUnit);
    void team;
    return {
        pctx: {
            states: new Map(live.map((s) => [s.id, { category: s.category }])),
            defaultStateId: defaultState?.id ?? null,
            typeIds,
            estimateUnit,
            people: decisions,
            customFields,
            fieldSets,
            cycleSprints: new Set(scope.kind === 'jira' ? (scope.planned?.cycles ?? []).map((c) => c.sprintId) : []),
            projectKey: scope.kind === 'jira' ? scope.catalogue.project.key : null,
        },
        teamId,
        project,
        projectEntity: projectEntity ?? null,
        projectDeleted,
        keepPrefix,
        lastNumber: project ? await ProjectRepository.lastNumber(db, ctx, project.id) : 0,
        headerCount: scope.kind === 'csv' ? scope.shape.headers.length : 0,
    };
}

/** The people's current answers: a decision, else the suggestion (the plan's assignee and authors). */
export async function peopleDecisions(db: PrismaTx, ctx: RequestContext, importId: string): Promise<Map<string, string | null>> {
    const rows = await ImportPersonMatchRepository.list(db, ctx, importId, 5_000);
    return new Map(rows.map((r) => [r.sourceUserId, r.matchedUserId]));
}

/** Plain text cut to what item text holds (rule 14): at most 30,000 characters and 2,000 lines. */
export function cutImportedText(text: string): string {
    let out = text.length > 30_000 ? text.slice(0, 30_000) : text;
    const lines = out.split('\n');
    if (lines.length > 2_000) out = lines.slice(0, 2_000).join('\n');
    return out;
}

// ─── The dry run ───────────────────────────────────────────────────────────

export interface ImportJobResult {
    importId: string;
    outcome: 'done' | 'next' | 'skipped' | 'failed' | 'waiting';
    rows: number;
}

/** Read the file into the staged copy, in the file's order, then delete it (decision 731, rule 22). */
async function stageFile(ctx: RequestContext, row: WorkImportRow, scope: CsvScope): Promise<number | null> {
    if (!row.csvFileId || !(await csvFileExists(row.csvFileId))) return null;
    // A dry run interrupted while staging left a part: begin again.
    await runInTenantContext(ctx, (db) => ImportStagedRepository.deleteFor(db, ctx, row.id));
    let ordinal = 0;
    let header = true;
    let batch: Parameters<typeof ImportStagedRepository.insertMany>[3][number][] = [];
    const flush = async () => {
        if (batch.length === 0) return;
        const rows = batch;
        batch = [];
        await runInTenantContext(ctx, (db) => ImportStagedRepository.insertMany(db, ctx, row.id, rows));
    };
    await readCsvRecords(row.csvFileId, scope.shape, async (records) => {
        for (const r of records) {
            if (header) {
                header = false;
                continue;
            }
            const payload: CsvStagedPayload = { line: r.line, cells: r.cells };
            const text = JSON.stringify(payload);
            batch.push({ ordinal, entityKind: 'WORK_ITEM', sourceEntityId: `line:${r.line}`, payloadEncrypted: text, contentHash: sha256(text) });
            ordinal++;
            if (batch.length >= STAGE_PAGE) await flush();
        }
    });
    await flush();
    return ordinal;
}

/** Each staged row as the order pass needs it. */
interface IndexedRow {
    id: string;
    line: number;
    ident: CsvRowIdentity;
}

export async function readAllStaged<T, P = CsvStagedPayload>(ctx: RequestContext, importId: string, each: (r: { id: string; ordinal: number; entityKind: string; payload: P; outcomeCode: string | null }) => T): Promise<T[]> {
    const out: T[] = [];
    let from = 0;
    for (;;) {
        // guardrail-allow: n+1 — the staged copy's walk, 500 rows a page in their order (at most 100,000 rows).
        const page = await runInTenantContext(ctx, (db) => ImportStagedRepository.page(db, ctx, importId, from, STAGE_PAGE));
        for (const r of page) out.push(each({ id: r.id, ordinal: r.ordinal, entityKind: r.entityKind, payload: JSON.parse(r.payloadEncrypted) as P, outcomeCode: r.outcomeCode }));
        if (page.length < STAGE_PAGE) break;
        from = page[page.length - 1]!.ordinal + 1;
    }
    return out;
}

/** The people's suggestions (decision 728, rule 11): an exact address of an ACTIVE member, never a Guest, never a look-alike. */
export async function matchPeople(db: PrismaTx, ctx: RequestContext, row: WorkImportRow, people: ReadonlyMap<string, { written: string; email: string | null }>): Promise<void> {
    const existing = new Map((await ImportPersonMatchRepository.list(db, ctx, row.id, 5_000)).map((r) => [r.sourceUserId, r]));
    // An import again starts from the previous import's decisions.
    const previous = row.previousImportId ? new Map((await ImportPersonMatchRepository.list(db, ctx, row.previousImportId, 5_000)).map((r) => [r.sourceUserId, r])) : new Map();
    const hashes = new Map<string, string>();
    for (const [id, person] of people) {
        const address = (person.email ?? '').trim();
        if (!address.includes('@') || hasAsciiLookalike(address)) continue;
        hashes.set(id, hashForLookup(address));
    }
    const members = await MembershipRepository.activeByEmailHashes(db, ctx, [...hashes.values()]);
    const byHash = new Map(members.map((m) => [m.emailHash, m.userId]));
    const rows = [...people].slice(0, 5_000).map(([sourceUserId, { written: raw }]) => {
        // The name as the file wrote it, cleaned as every stored name is (shown as text on the import's page).
        const written = sanitizePlainText(raw).trim().slice(0, 200) || sourceUserId.slice(0, 200);
        const kept = existing.get(sourceUserId) ?? previous.get(sourceUserId);
        if (kept?.decidedByUserId) {
            return { sourceUserId, displayNameEncrypted: written, sourceEmailHash: hashes.get(sourceUserId) ?? null, basis: kept.basis, matchedUserId: kept.matchedUserId, decidedByUserId: kept.decidedByUserId };
        }
        const hash = hashes.get(sourceUserId) ?? null;
        const matched = hash ? (byHash.get(hash) ?? null) : null;
        return { sourceUserId, displayNameEncrypted: written, sourceEmailHash: hash, basis: matched ? ('EMAIL' as const) : ('NOBODY' as const), matchedUserId: matched, decidedByUserId: null };
    });
    await ImportPersonMatchRepository.replace(db, ctx, row.id, rows);
}

/**
 * The dry run (decision 731): stage the file if not yet, order and plan
 * every row, count what the import will do. Writes nothing of the
 * workspace but the staged rows, the people's suggestions and the counts.
 */
export async function processImportDryRun(payload: { tenantId: string; importId: string }): Promise<ImportJobResult> {
    return runJob('import-dry-run', async () => {
        // Closed (rule 1): the chain stops here; the watchdog restarts it once imports open again.
        if (!isImportOpen()) return { importId: payload.importId, outcome: 'skipped', rows: 0 };
        const row = await readImportAsSystem(payload.tenantId, payload.importId);
        if (!row || row.status !== 'CHECKING') return { importId: payload.importId, outcome: 'skipped', rows: 0 };
        // Jira's own switch (rule 1): closed, the chain waits here as it does for `IMPORTS`.
        if (row.sourceKind === 'JIRA' && !isJiraImportOpen()) return { importId: row.id, outcome: 'skipped', rows: 0 };
        const mapping = parseTargetMapping(row);
        if (!mapping) {
            await failImport(payload.tenantId, row.id, 'MAPPING_MISSING');
            return { importId: row.id, outcome: 'failed', rows: 0 };
        }
        const ctx = await actingContext(row, payload.tenantId, 'import-dry-run', mapping.target.kind === 'new');
        if (!ctx) return { importId: row.id, outcome: 'failed', rows: 0 };
        try {
            if ('kind' in mapping) {
                const r = await jiraDryRun(ctx, row, mapping);
                return { importId: row.id, outcome: r === 'waiting' ? 'waiting' : 'done', rows: r === 'waiting' ? 0 : r };
            }
            const rows = await dryRun(ctx, row, mapping);
            return { importId: row.id, outcome: 'done', rows };
        } catch (err) {
            logger.warn('import dry run failed', { component: 'import', importId: row.id, code: jiraFailureOf(err) ?? 'ERROR', error: err instanceof Error ? err.name : 'unknown' });
            await failImport(payload.tenantId, row.id, jiraFailureOf(err) ?? (err as { reason?: string }).reason ?? codeOf(err));
            return { importId: row.id, outcome: 'failed', rows: 0 };
        }
    });
}

async function dryRun(ctx: RequestContext, row: WorkImportRow, mapping: CsvMapping): Promise<number> {
    const scope = parseScope(row);
    let staged = row.stagedCount;
    if (staged === 0) {
        const n = await stageFile(ctx, row, scope);
        if (n === null) throw Object.assign(new Error('The file is gone'), { reason: 'FILE_GONE' });
        staged = n;
        const fileId = row.csvFileId;
        await runInTenantContext(ctx, (db) => WorkImportRepository.claim(db, ctx, row.id, ['CHECKING'], { stagedCount: staged, csvFileId: null, progressedAt: new Date() }));
        if (fileId) await deleteCsvFile(fileId);
    }
    if (staged > IMPORT_LIMITS.maxItems) throw Object.assign(new Error('Too many rows'), { reason: 'IMPORT_SCOPE_TOO_LARGE' });

    // Pass A: identities, people and the values the mapping can map, in the current order.
    const people = new Map<string, { written: string; email: string | null }>();
    const found = { statuses: new Map<string, string>(), types: new Map<string, string>(), priorities: new Map<string, string>() };
    const index = await readAllStaged<IndexedRow>(ctx, row.id, (r) => {
        // A CSV person is named by what the file wrote; an address there is the one matched (decision 728).
        for (const p of csvRowPeople(r.payload.cells, mapping)) if (!people.has(p.id)) people.set(p.id, { written: p.written, email: p.written.includes('@') ? p.written : null });
        const v = csvRowValues(r.payload.cells, mapping);
        if (v.status && found.statuses.size < 200 && !found.statuses.has(v.status)) found.statuses.set(v.status, v.status);
        if (v.type && found.types.size < 200 && !found.types.has(v.type)) found.types.set(v.type, v.type);
        if (v.priority && found.priorities.size < 200 && !found.priorities.has(v.priority)) found.priorities.set(v.priority, v.priority);
        return { id: r.id, line: r.payload.line, ident: csvRowIdentity(r.payload.cells, mapping) };
    });
    // Back to the file's order before ordering again (a mapping changed since keeps no earlier order).
    index.sort((a, b) => a.line - b.line);
    await runInTenantContext(ctx, (db) => matchPeople(db, ctx, row, people));

    // The write order: parents first (decision 731), duplicates refused (rule 21).
    const order = orderCsvRows(index.map((r) => ({ sourceEntityId: r.ident.sourceEntityId, names: r.ident.names, parentRef: r.ident.parentRef, refused: false, keyNumber: r.ident.keyNumber })));
    const position = new Array<number>(index.length);
    order.order.forEach((fileIndex, ord) => {
        position[fileIndex] = ord;
    });
    await runInTenantContext(
        ctx,
        async (db) => {
            await ImportStagedRepository.reorder(
                db,
                ctx,
                row.id,
                index.map((r, i) => ({ id: r.id, ordinal: position[i]!, sourceEntityId: order.duplicate[i] ? `dup:${r.line}` : r.ident.sourceEntityId })),
            );
            await ImportStagedRepository.clearOutcomes(db, ctx, row.id);
        },
        { timeout: 120_000 },
    );

    // Pass B: each row's plan, in the write order.
    const decisions = await runInTenantContext(ctx, (db) => peopleDecisions(db, ctx, row.id));
    const cat = await runInTenantContext(ctx, (db) => loadCatalogue(db, ctx, row, mapping, decisions));
    const counts: ImportCounts = {};
    const refused: Record<string, number> = {};
    const notes: Record<string, number> = {};
    const keys = { kept: 0, renumbered: 0 };
    let blocking = 0;
    let last = cat.lastNumber;
    const labels = new Map<string, string>();
    const notWritten = new Set<number>();
    const byOrdinal = order.order;
    let from = 0;
    if (mapping.target.kind === 'new') addCount(counts, 'PROJECT', !cat.projectEntity || !cat.project ? 'CREATED' : cat.projectDeleted ? 'RESTORED' : 'UNCHANGED');
    for (;;) {
        // guardrail-allow: n+1 — the plan's walk, 100 staged rows a page, each page's records read in one batch.
        const page = await runInTenantContext(ctx, (db) => ImportStagedRepository.page(db, ctx, row.id, from, PLAN_PAGE));
        if (page.length === 0) break;
        const codes: Array<{ ordinal: number; outcome: null; code: string | null }> = [];
        const planned: Array<{ ordinal: number; fileIndex: number; plan: PlannedItem; ident: CsvRowIdentity }> = [];
        for (const r of page) {
            const fileIndex = byOrdinal[r.ordinal]!;
            const p = JSON.parse(r.payloadEncrypted) as CsvStagedPayload;
            if (order.duplicate[fileIndex]) {
                codes.push({ ordinal: r.ordinal, outcome: null, code: 'DUPLICATE_ROW' });
                notWritten.add(fileIndex);
                continue;
            }
            const plan = planCsvRow(p.cells, cat.headerCount, mapping, cat.pctx, r.sourceEntityId);
            if (!plan.ok) {
                codes.push({ ordinal: r.ordinal, outcome: null, code: plan.code });
                notWritten.add(fileIndex);
                continue;
            }
            const parent = order.parentOf[fileIndex] ?? null;
            const note = order.notes[fileIndex] ?? (parent !== null && notWritten.has(parent) ? 'PARENT_REFUSED' : null);
            codes.push({ ordinal: r.ordinal, outcome: null, code: note });
            planned.push({ ordinal: r.ordinal, fileIndex, plan: plan.item, ident: index[fileIndex]!.ident });
        }
        // What this source already wrote, and those items as they are now.
        const predicted = await runInTenantContext(ctx, (db) => predictPage(db, ctx, row, planned.map((x) => ({ sourceEntityId: x.ident.sourceEntityId, plan: x.plan }))));
        planned.forEach((x, i) => {
            const outcome = predicted.items[i]!;
            addCount(counts, 'WORK_ITEM', outcome);
            if (outcome === 'SKIPPED') {
                notWritten.add(x.fileIndex);
                addCount(counts, 'COMMENT', 'SKIPPED', x.plan.comments.length);
            } else {
                for (const c of x.plan.comments) addCount(counts, 'COMMENT', predicted.comments.has(c.sourceEntityId) ? 'UNCHANGED' : 'CREATED');
            }
            if (outcome === 'CREATED') {
                for (const l of x.plan.labels) if (!labels.has(foldValue(l))) labels.set(foldValue(l), l);
                if (cat.keepPrefix && x.ident.keyPrefix === cat.keepPrefix && x.ident.keyNumber !== null) {
                    if (x.ident.keyNumber > last) {
                        last = x.ident.keyNumber;
                        keys.kept++;
                    } else {
                        last++;
                        keys.renumbered++;
                    }
                } else {
                    last++;
                }
            }
        });
        for (const c of codes) {
            if (!c.code) continue;
            if (REFUSAL_CODES.has(c.code)) {
                refused[c.code] = (refused[c.code] ?? 0) + 1;
                addCount(counts, 'WORK_ITEM', 'REFUSED');
                if (c.code === 'FIELD_SET_UNMET') blocking++;
            } else {
                notes[c.code] = (notes[c.code] ?? 0) + 1;
            }
        }
        await runInTenantContext(ctx, (db) => ImportStagedRepository.setOutcomes(db, ctx, row.id, codes));
        from = page[page.length - 1]!.ordinal + 1;
    }
    // The labels the created items name (decision 731): an existing one is reused.
    const existing = await runInTenantContext(ctx, (db) => LabelRepository.list(db, ctx, { teamId: cat.teamId }));
    const live = new Set(existing.map((l) => foldValue(l.name)));
    for (const folded of labels.keys()) addCount(counts, 'LABEL', live.has(folded) ? 'UNCHANGED' : 'CREATED');

    const summary = { counts: normaliseCounts(counts), refused, notes, keys, rows: staged, blocking };
    const nextScope: CsvScope = {
        ...scope,
        found: { statuses: [...found.statuses.values()].sort(), types: [...found.types.values()].sort(), priorities: [...found.priorities.values()].sort() },
    };
    const done = await runInTenantContext(ctx, async (db) => {
        const ok = await WorkImportRepository.claim(
            db,
            ctx,
            row.id,
            ['CHECKING'],
            { status: 'CHECKED', checkedAt: new Date(), progressedAt: new Date(), dryRunCountsJson: summary, scopeEncrypted: JSON.stringify(nextScope) },
            { bump: true },
        );
        if (ok) {
            await logEvent(db, ctx, {
                action: 'WORK_IMPORT_DRY_RUN_COMPLETED',
                entityType: 'WorkImport',
                entityId: row.id,
                details: 'An import\'s dry run finished',
                detailsJson: { category: 'status_change', entityName: 'WorkImport', fromStatus: 'CHECKING', toStatus: 'CHECKED' },
                metadata: { rows: staged, created: countOf(summary.counts, 'WORK_ITEM', 'CREATED'), refused: countOf(summary.counts, 'WORK_ITEM', 'REFUSED'), blocking },
            });
        }
        return ok;
    });
    return done ? staged : 0;
}

/**
 * What a page of planned rows will be (decision 732): created when the
 * source never wrote it; unchanged when its fields are the same; updated
 * when nobody changed the item since; kept when someone did; restored when
 * an undo deleted it; skipped when someone deleted it.
 */
export async function predictPage(
    db: PrismaTx,
    ctx: RequestContext,
    row: WorkImportRow,
    planned: ReadonlyArray<{ sourceEntityId: string; plan: PlannedItem }>,
): Promise<{ items: ImportEntityOutcome[]; comments: Set<string>; entities: Map<string, ImportedEntityRow> }> {
    const source = sourceOf(row);
    const entities = new Map((await ImportedEntityRepository.findMany(db, ctx, source, 'WORK_ITEM', planned.map((p) => p.sourceEntityId))).map((e) => [e.sourceEntityId, e]));
    const states = new Map((await WorkItemRepository.importStates(db, ctx, await visibleProjects(ctx, db), [...entities.values()].map((e) => e.islestoneId))).map((s) => [s.id, s]));
    const commentIds = planned.flatMap((p) => p.plan.comments.map((c) => c.sourceEntityId));
    const comments = new Set((await ImportedEntityRepository.findMany(db, ctx, source, 'COMMENT', commentIds)).map((c) => c.sourceEntityId));
    const items = planned.map(({ sourceEntityId, plan }) => itemOutcome(entities.get(sourceEntityId), entities.get(sourceEntityId) ? states.get(entities.get(sourceEntityId)!.islestoneId) : undefined, plan));
    return { items, comments, entities };
}

type ItemState = Awaited<ReturnType<typeof WorkItemRepository.importStates>>[number];

export function itemOutcome(entity: ImportedEntityRow | undefined, state: ItemState | undefined, plan: PlannedItem): ImportEntityOutcome {
    if (!entity) return 'CREATED';
    if (!state) return 'SKIPPED';
    if (state.deletedAt) return entity.undoneAt && state.deletionId ? 'RESTORED' : 'SKIPPED';
    if (entity.contentHash === plan.contentHash) return 'UNCHANGED';
    return state.version === entity.importedVersion ? 'UPDATED' : 'KEPT_EDITED';
}

// ─── The import ────────────────────────────────────────────────────────────

/** The next chunk, by a job id the watchdog shares (never a second chain, the map's "Jobs"). */
export async function enqueueImportChunk(tenantId: string, importId: string, ordinal: number, opts: { delay?: number; suffix?: string } = {}): Promise<void> {
    await enqueue(
        'import-write',
        { tenantId, importId, ordinal },
        { jobId: importJobId(importId, `${ordinal < 0 ? 'project' : ordinal}${opts.suffix ?? ''}`), ...(opts.delay ? { delay: opts.delay } : {}) },
    );
}

export async function processImportWrite(payload: { tenantId: string; importId: string; ordinal: number }): Promise<ImportJobResult> {
    return runJob('import-write', async () => {
        // Closed (rule 1): the chain stops here; the watchdog restarts it once imports open again.
        if (!isImportOpen()) return { importId: payload.importId, outcome: 'skipped', rows: 0 };
        const row = await readImportAsSystem(payload.tenantId, payload.importId);
        if (!row || row.status !== 'IMPORTING') return { importId: payload.importId, outcome: 'skipped', rows: 0 };
        const cursor = parseCursor(row);
        const expected = !cursor || cursor.phase === 'project' ? -1 : cursor.ordinal;
        // A duplicate or a stale chunk (the watchdog's, a resume's): the chain is elsewhere.
        if (!cursor || cursor.phase === 'done' || cursor.phase === 'undo' || payload.ordinal !== expected) return { importId: row.id, outcome: 'skipped', rows: 0 };
        if (!running.has(row.id) && running.size >= IMPORT_LIMITS.maxConcurrentInDeployment) {
            await enqueueImportChunk(payload.tenantId, row.id, payload.ordinal, { delay: 30_000, suffix: `w${Date.now()}` });
            return { importId: row.id, outcome: 'waiting', rows: 0 };
        }
        if (row.sourceKind === 'JIRA' && !isJiraImportOpen()) return { importId: row.id, outcome: 'skipped', rows: 0 };
        const mapping = parseTargetMapping(row);
        if (!mapping) {
            await failImport(payload.tenantId, row.id, 'MAPPING_MISSING');
            return { importId: row.id, outcome: 'failed', rows: 0 };
        }
        const ctx = await actingContext(row, payload.tenantId, 'import-write', mapping.target.kind === 'new');
        if (!ctx) return { importId: row.id, outcome: 'failed', rows: 0 };
        running.add(row.id);
        try {
            const r = cursor.phase === 'project' ? await projectPhase(ctx, row, mapping) : await itemsChunk(ctx, row, mapping, cursor);
            return { importId: row.id, ...r };
        } catch (err) {
            logger.warn('import chunk failed', { component: 'import', importId: row.id, code: jiraFailureOf(err) ?? 'ERROR', error: err instanceof Error ? err.name : 'unknown' });
            await failImport(payload.tenantId, row.id, jiraFailureOf(err) ?? codeOf(err));
            return { importId: row.id, outcome: 'failed', rows: 0 };
        } finally {
            running.delete(row.id);
        }
    });
}

/** Lock the import and check the chain is where this chunk thinks: else the chunk writes nothing. */
export async function lockChain(db: PrismaTx, ctx: RequestContext, importId: string, phase: ImportCursor['phase'], ordinal: number): Promise<WorkImportRow | null> {
    const row = await WorkImportRepository.lock(db, ctx, importId);
    const cursor = row ? parseCursor(row) : null;
    if (!row || row.status !== 'IMPORTING' || !cursor || cursor.phase !== phase || (phase === 'items' && cursor.ordinal !== ordinal)) return null;
    return row;
}

/** The first chunk: the project (decision 725). A new one is created, or this source's earlier one found or restored. */
async function projectPhase(ctx: RequestContext, row: WorkImportRow, mapping: CsvMapping | JiraMapping): Promise<Omit<ImportJobResult, 'importId'>> {
    const outcome = await runInTenantContext(
        ctx,
        async (db) => {
            const locked = await lockChain(db, ctx, row.id, 'project', 0);
            if (!locked) return null;
            await markTransactionImport(db, row.id);
            const counts: ImportCounts = {};
            let projectId: string;
            if (mapping.target.kind === 'existing') {
                projectId = mapping.target.projectId;
            } else {
                const [entity] = await ImportedEntityRepository.findMany(db, ctx, sourceOf(row), 'PROJECT', [projectEntityIdOf(row)]);
                const existing = entity ? await ProjectRepository.getAny(db, ctx, entity.islestoneId) : null;
                if (entity && existing) {
                    const restored = existing.deletedAt ? await setImportedProjectDeletedInTx(db, ctx, existing.id, false, row.id) : false;
                    await ImportedEntityRepository.touched(db, ctx, entity.id, row.id, {});
                    addCount(counts, 'PROJECT', restored ? 'RESTORED' : 'UNCHANGED');
                    projectId = existing.id;
                } else {
                    const created = await createImportedProjectInTx(db, ctx, { teamId: mapping.target.teamId, name: mapping.target.name, keyPrefix: mapping.target.keyPrefix }, row.id);
                    if (entity) await ImportedEntityRepository.touched(db, ctx, entity.id, row.id, { islestoneId: created.id, contentHash: sha256('project') });
                    else await ImportedEntityRepository.createMany(db, ctx, sourceOf(row), row.id, [{ entityKind: 'PROJECT', sourceEntityId: projectEntityIdOf(row), islestoneId: created.id, contentHash: sha256('project') }]);
                    addCount(counts, 'PROJECT', 'CREATED');
                    projectId = created.id;
                }
            }
            // A Jira import's cycles (its sprints) and milestones (its versions), before any item names them.
            if (row.sourceKind === 'JIRA') await jiraProjectExtrasInTx(db, ctx, row, projectId, counts);
            const prior = parseOutcome(locked.outcomeCountsJson) ?? { counts: {}, refused: {}, peopleGone: 0 };
            // The base every created row's sort key is planned from (rule 6 of the as-built list).
            const sortBase = await WorkItemRepository.lastSortKey(db, ctx, projectId);
            await WorkImportRepository.claim(db, ctx, row.id, ['IMPORTING'], {
                cursorJson: { phase: 'items', ordinal: 0, projectId, sortBase } satisfies ImportCursor as object,
                outcomeCountsJson: { ...prior, counts: normaliseCounts(mergeCounts(parseCounts(prior.counts), counts)) },
                progressedAt: new Date(),
            });
            return projectId;
        },
        CHUNK_TX,
    );
    if (outcome === null) return { outcome: 'skipped', rows: 0 };
    await enqueueImportChunk(ctx.tenantId, row.id, 0);
    return { outcome: 'next', rows: 0 };
}

export interface ChunkRow {
    ordinal: number;
    code: string | null;
    payload: unknown;
    sourceEntityId: string;
}

/**
 * What the item chunk asks of a source (5.5b): a staged row's identity and
 * its plan. A CSV row's is the file's columns (`csv-plan.ts`), a Jira
 * issue's its fields (`jira-plan.ts`); the chunk is the same for both.
 */
export interface ItemAdapter {
    /** The source's name in an imported comment's marker ("Imported from CSV", decision 774). */
    label: string;
    identity(payload: unknown): CsvRowIdentity;
    plan(payload: unknown, rowId: string): ReturnType<typeof planCsvRow>;
}

function csvItemAdapter(mapping: CsvMapping, cat: Catalogue): ItemAdapter {
    return {
        label: 'CSV',
        identity: (payload) => csvRowIdentity((payload as CsvStagedPayload).cells, mapping),
        plan: (payload, rowId) => planCsvRow((payload as CsvStagedPayload).cells, cat.headerCount, mapping, cat.pctx, rowId),
    };
}

/** One chunk of items (decision 735): at most 100 or 30 seconds, one transaction, in the project's queue. */
async function itemsChunk(ctx: RequestContext, row: WorkImportRow, mapping: CsvMapping | JiraMapping, cursor: ImportCursor): Promise<Omit<ImportJobResult, 'importId'>> {
    const projectId = cursor.projectId!;
    const page = await runInTenantContext(ctx, (db) => ImportStagedRepository.page(db, ctx, row.id, cursor.ordinal, IMPORT_LIMITS.chunkItems));
    if (page.length === 0) return completeImport(ctx, row);
    // A chunk is one kind (5.5b): a Jira import's items, then its relations, then its attachments.
    const kind = page[0]!.entityKind;
    const end = page.findIndex((r) => r.entityKind !== kind);
    const run = end < 0 ? page : page.slice(0, end);
    const rows: ChunkRow[] = run.map((r) => ({ ordinal: r.ordinal, code: r.outcomeCode, payload: JSON.parse(r.payloadEncrypted) as unknown, sourceEntityId: r.sourceEntityId }));
    if (kind === 'RELATION') return jiraRelationsChunk(ctx, row, cursor, rows);
    if (kind === 'ATTACHMENT') return jiraAttachmentsChunk(ctx, row, cursor, rows);
    const decisions = await runInTenantContext(ctx, (db) => peopleDecisions(db, ctx, row.id));
    const cat = await runInTenantContext(ctx, (db) => loadCatalogue(db, ctx, row, mapping, decisions));
    const adapter = 'kind' in mapping ? jiraItemAdapter(mapping, cat) : csvItemAdapter(mapping, cat);
    const project = await runInTenantContext(ctx, (db) => ProjectRepository.getAny(db, ctx, projectId));
    if (!project) throw Object.assign(new Error('Project not found'), { details: { reason: 'PROJECT_NOT_FOUND' } });
    const systemUserId = await ensureTenantSystemUser(ctx.tenantId);
    const started = Date.now();

    const write = () =>
        runInTenantContext(
            ctx,
            async (db) => {
                const locked = await lockChain(db, ctx, row.id, 'items', cursor.ordinal);
                if (!locked) return null;
                // The graph lock FIRST when a row names a parent (rule 6), then the sequence row (each create), then items.
                if (rows.some((r) => !r.code || !REFUSAL_CODES.has(r.code))) await lockWorkItemGraph(db, ctx.tenantId);
                await markTransactionImport(db, row.id);
                const placement = cursor.sortBase === undefined ? null : { base: cursor.sortBase, count: Math.max(row.stagedCount, rows[rows.length - 1]!.ordinal + 1) };
                const out = await writeRows(db, ctx, row, mapping, adapter, cat, { id: project.id, keyPrefix: project.keyPrefix }, rows, systemUserId, started, placement);
                const prior = parseOutcome(locked.outcomeCountsJson) ?? { counts: {}, refused: {}, peopleGone: 0 };
                const refused = { ...prior.refused };
                for (const [code, n] of Object.entries(out.refused)) refused[code] = (refused[code] ?? 0) + n;
                const next = out.lastOrdinal + 1;
                await WorkImportRepository.claim(db, ctx, row.id, ['IMPORTING'], {
                    cursorJson: { phase: 'items', ordinal: next, projectId, sortBase: cursor.sortBase } satisfies ImportCursor as object,
                    outcomeCountsJson: {
                        counts: normaliseCounts(mergeCounts(parseCounts(prior.counts), out.counts)),
                        refused,
                        peopleGone: prior.peopleGone + out.peopleGone,
                        ...(row.sourceKind === 'JIRA' ? { changes: (prior.changes ?? 0) + out.changes } : {}),
                    },
                    progressedAt: new Date(),
                });
                return { next, written: out.written };
            },
            CHUNK_TX,
        );
    const done = await inWorkItemGraphQueue(ctx.tenantId, () => inProjectSequenceQueue(ctx.tenantId, projectId, write));
    if (!done) return { outcome: 'skipped', rows: 0 };
    await enqueueImportChunk(ctx.tenantId, row.id, done.next);
    return { outcome: 'next', rows: done.written };
}

/** The labels of the team, found or created (decision 731: an existing label of that name is reused). */
async function labelIdsFor(
    db: PrismaTx,
    ctx: RequestContext,
    row: WorkImportRow,
    teamId: string,
    names: readonly string[],
    known: Map<string, string>,
    counts: ImportCounts,
): Promise<string[]> {
    const out: string[] = [];
    for (const name of names) {
        const folded = foldValue(name);
        let id = known.get(folded);
        const sourceEntityId = `label:${folded}`.slice(0, 512);
        // guardrail-allow: n+1 — at most a row's labels; a label is looked up once per import (its record says whether it was counted).
        const [entity] = await ImportedEntityRepository.findMany(db, ctx, sourceOf(row), 'LABEL', [sourceEntityId]);
        if (!id) {
            const clean = sanitizePlainText(name).trim().slice(0, 50);
            // guardrail-allow: n+1 — a new label once per name per import.
            const sortKey = keyBetween(await LabelRepository.lastSortKey(db, ctx), null);
            // guardrail-allow: n+1 — as above.
            const label = await LabelRepository.create(db, ctx, { teamId, name: clean, sortKey });
            // guardrail-allow: n+1 — as above.
            await logEvent(db, ctx, {
                action: 'LABEL_CREATED',
                entityType: 'Label',
                entityId: label.id,
                details: `Created label ${clean} from an import`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'Label', operation: 'created', via: 'import' },
                metadata: { teamId, importId: row.id },
            });
            id = label.id;
            known.set(folded, id);
            addCount(counts, 'LABEL', 'CREATED');
            if (entity) await ImportedEntityRepository.touched(db, ctx, entity.id, row.id, { islestoneId: id });
            else await ImportedEntityRepository.createMany(db, ctx, sourceOf(row), row.id, [{ entityKind: 'LABEL', sourceEntityId, islestoneId: id, contentHash: sha256(folded) }]);
        } else if (!entity || entity.lastImportId !== row.id) {
            // An existing label, counted once in this import.
            addCount(counts, 'LABEL', 'UNCHANGED');
            if (entity) await ImportedEntityRepository.touched(db, ctx, entity.id, row.id, {});
            else await ImportedEntityRepository.createMany(db, ctx, sourceOf(row), row.id, [{ entityKind: 'LABEL', sourceEntityId, islestoneId: id, contentHash: sha256(folded) }]);
        }
        out.push(id);
    }
    return out;
}

/** An imported comment's marker (decisions 729 and 774): "Imported from CSV · <author as written> · <date>". */
function importedCommentHead(label: string, c: { authorName: string | null; at: Date | null }): string {
    return [`Imported from ${label}`, c.authorName ? sanitizePlainText(c.authorName).slice(0, 200) : null, c.at ? c.at.toISOString().slice(0, 10) : null].filter(Boolean).join(' · ');
}

/** The comment a row's cell becomes (decision 729): the marker, then the text. */
function importedCommentText(label: string, c: { text: string; authorName: string | null; at: Date | null }): string {
    return `${importedCommentHead(label, c)}\n${cutImportedText(c.text)}`;
}

/** A comment's item text: a source document after its marker as a paragraph (5.5b), else the marker and the text. */
function importedCommentItemText(label: string, c: PlannedComment): ReturnType<typeof itemTextFromInput> {
    if (c.doc) {
        const head = { type: 'paragraph', content: [{ type: 'text', text: importedCommentHead(label, c), marks: [{ type: 'italic' }] }] };
        return itemTextFromInput({ type: 'doc', content: [head, ...c.doc.content] }, { field: 'comment', mentions: NO_MENTIONS });
    }
    return itemTextFromInput(importedCommentText(label, c), { field: 'comment', mentions: NO_MENTIONS });
}

async function writeRows(
    db: PrismaTx,
    ctx: RequestContext,
    row: WorkImportRow,
    mapping: CsvMapping | JiraMapping,
    adapter: ItemAdapter,
    cat: Catalogue,
    project: { id: string; keyPrefix: string },
    rows: readonly ChunkRow[],
    systemUserId: string,
    started: number,
    placement: { base: string | null; count: number } | null,
): Promise<{ counts: ImportCounts; refused: Record<string, number>; peopleGone: number; lastOrdinal: number; written: number; changes: number }> {
    const source = sourceOf(row);
    const counts: ImportCounts = {};
    const refused: Record<string, number> = {};
    let peopleGone = 0;
    let written = 0;
    let changes = 0;
    const changeRows: Array<{ workItemId: string; workImportId: string; occurredAt: Date; ordinal: number; changeEncrypted: string }> = [];
    let lastOrdinal = rows[0]!.ordinal - 1;

    const v = await visibleProjects(ctx, db);
    const entities = new Map((await ImportedEntityRepository.findMany(db, ctx, source, 'WORK_ITEM', rows.map((r) => r.sourceEntityId))).map((e) => [e.sourceEntityId, e]));
    const states = new Map((await WorkItemRepository.importStates(db, ctx, v, [...entities.values()].map((e) => e.islestoneId))).map((s) => [s.id, s]));
    const labelsKnown = new Map((await LabelRepository.list(db, ctx, { teamId: cat.teamId })).map((l) => [foldValue(l.name), l.id]));
    // The people the rows name, locked FOR KEY SHARE (rule 12): one gone since the mapping is written as nobody.
    const named = new Set<string>();
    for (const [, userId] of cat.pctx.people) if (userId) named.add(userId);
    if (mapping.defaults.assigneeId) named.add(mapping.defaults.assigneeId);
    const activePeople = await MembershipRepository.lockActiveUserIds(db, ctx, [...named]);
    // Parents named in this chunk and the ones this import wrote before it.
    const inChunk = new Map<string, string>();
    const parentLookups = rows.flatMap((r) => {
        const ref = adapter.identity(r.payload).parentRef;
        return ref ? parentNames(ref) : [];
    });
    const earlier = await ImportedEntityRepository.itemsOfImportByName(db, ctx, source, row.id, {
        sourceEntityIds: parentLookups.filter((n) => n.startsWith('id:')),
        sourceKeys: parentLookups.filter((n) => n.startsWith('key:')).map((n) => n.slice(4)),
    });
    const parentByName = new Map<string, string>();
    for (const e of earlier) {
        if (!parentByName.has(e.sourceEntityId)) parentByName.set(e.sourceEntityId, e.islestoneId);
        if (e.sourceKey && !parentByName.has(`key:${e.sourceKey}`)) parentByName.set(`key:${e.sourceKey}`, e.islestoneId);
    }
    const commentEntities = new Map<string, ImportedEntityRow>();
    const outcomes: Array<{ ordinal: number; outcome: ImportEntityOutcome; code: string | null }> = [];
    const newEntities: Array<{ entityKind: ImportEntityKind; sourceEntityId: string; sourceKey?: string | null; islestoneId: string; importedVersion?: number | null; contentHash: string }> = [];

    // The comments this source already wrote, for the rows' comments.
    const allComments: string[] = [];
    const plans = rows.map((r) => {
        if (r.code && REFUSAL_CODES.has(r.code)) return null;
        const plan = adapter.plan(r.payload, r.sourceEntityId);
        if (plan.ok) for (const c of plan.item.comments) allComments.push(c.sourceEntityId);
        return plan;
    });
    for (const e of await ImportedEntityRepository.findMany(db, ctx, source, 'COMMENT', allComments)) commentEntities.set(e.sourceEntityId, e);
    // The cycles and milestones a Jira import's project phase made (by their source ids).
    const refsOf = (kind: 'CYCLE' | 'MILESTONE', prefix: string, refs: Array<string | null | undefined>) => {
        const ids = [...new Set(refs.filter((x): x is string => !!x).map((x) => `${prefix}${x}`))];
        return ImportedEntityRepository.findMany(db, ctx, source, kind, ids);
    };
    const okPlans = plans.flatMap((p) => (p && p.ok ? [p.item] : []));
    const cycleIds = new Map((await refsOf('CYCLE', 'sprint:', okPlans.map((p) => p.cycleRef))).map((e) => [e.sourceEntityId.slice('sprint:'.length), e.islestoneId]));
    const milestoneIds = new Map((await refsOf('MILESTONE', 'version:', okPlans.map((p) => p.milestoneRef))).map((e) => [e.sourceEntityId.slice('version:'.length), e.islestoneId]));

    for (let i = 0; i < rows.length; i++) {
        const r = rows[i]!;
        if (i > 0 && Date.now() - started > IMPORT_LIMITS.chunkMillis) break;
        lastOrdinal = r.ordinal;
        const plan = plans[i];
        if (!plan || !plan.ok) {
            const code = plan && !plan.ok ? plan.code : (r.code ?? 'VALUE_INVALID');
            outcomes.push({ ordinal: r.ordinal, outcome: 'REFUSED', code });
            refused[code] = (refused[code] ?? 0) + 1;
            addCount(counts, 'WORK_ITEM', 'REFUSED');
            continue;
        }
        const item = plan.item;
        const ident = adapter.identity(r.payload);
        const descriptionInput = item.descriptionDoc ?? (item.description === null ? null : cutImportedText(item.description));
        const entity = entities.get(r.sourceEntityId);
        const state = entity ? states.get(entity.islestoneId) : undefined;
        const outcome = itemOutcome(entity, state, item);
        let itemId: string | null = null;
        let number = state?.number ?? 0;
        switch (outcome) {
            case 'SKIPPED':
                outcomes.push({ ordinal: r.ordinal, outcome, code: 'ITEM_DELETED' });
                addCount(counts, 'WORK_ITEM', 'SKIPPED');
                addCount(counts, 'COMMENT', 'SKIPPED', item.comments.length);
                if (entity) await ImportedEntityRepository.touched(db, ctx, entity.id, row.id, {});
                continue;
            case 'UNCHANGED':
            case 'KEPT_EDITED':
                itemId = entity!.islestoneId;
                // guardrail-allow: n+1 — one record per row, at most a chunk's 100.
                await ImportedEntityRepository.touched(db, ctx, entity!.id, row.id, {});
                break;
            case 'UPDATED': {
                itemId = entity!.islestoneId;
                // guardrail-allow: n+1 — one versioned write per updated row, at most a chunk's 100 (the edit's own path, decision 732).
                await updateWorkItemInTx(
                    db,
                    ctx,
                    itemId,
                    { title: item.title, description: descriptionInput, priority: item.priority, startDate: item.startDate, dueDate: item.dueDate },
                    state!.version,
                    { via: 'import', importId: row.id },
                );
                // guardrail-allow: n+1 — as above.
                await ImportedEntityRepository.touched(db, ctx, entity!.id, row.id, { importedVersion: state!.version + 1, contentHash: item.contentHash });
                break;
            }
            case 'RESTORED': {
                itemId = entity!.islestoneId;
                // guardrail-allow: n+1 — one restore per restored row (decision 733), at most a chunk's 100.
                await restoreImportedItemsInTx(db, ctx, state!.projectId, state!.deletionId!, [{ id: state!.id, sortKey: state!.sortKey }]);
                // guardrail-allow: n+1 — as above.
                await logEvent(db, ctx, {
                    action: 'WORK_ITEM_RESTORED',
                    entityType: 'WorkItem',
                    entityId: itemId,
                    details: 'Restored a work item with an import',
                    detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'restored', via: 'import' },
                    metadata: { importId: row.id, deletionId: state!.deletionId },
                });
                // guardrail-allow: n+1 — as above.
                await ImportedEntityRepository.touched(db, ctx, entity!.id, row.id, { importedVersion: state!.version + 1 });
                break;
            }
            case 'CREATED': {
                // guardrail-allow: n+1 — a row's labels, found or created once per import.
                const labelIds = await labelIdsFor(db, ctx, row, cat.teamId, item.labels, labelsKnown, counts);
                let parentId: string | null = null;
                if (ident.parentRef && !(r.code && PARENT_DROPPED.has(r.code))) {
                    for (const name of parentNames(ident.parentRef)) {
                        parentId = inChunk.get(name) ?? parentByName.get(name) ?? null;
                        if (parentId) break;
                    }
                }
                let assigneeId = item.assigneeId;
                if (assigneeId && !activePeople.has(assigneeId)) {
                    assigneeId = null;
                    peopleGone++;
                }
                const keep = cat.keepPrefix !== null && cat.keepPrefix === project.keyPrefix && ident.keyPrefix === project.keyPrefix && ident.keyNumber !== null;
                // guardrail-allow: n+1 — one create per row through the create path (decision 735), at most a chunk's 100.
                const created = await createWorkItemInTx(
                    db,
                    ctx,
                    {
                        projectId: project.id,
                        typeId: item.typeId,
                        title: item.title,
                        description: descriptionInput,
                        stateId: item.stateId,
                        priority: item.priority,
                        assigneeId,
                        parentId,
                        labelIds,
                        startDate: item.startDate,
                        dueDate: item.dueDate,
                        ...(item.estimate !== null ? (cat.pctx.estimateUnit === 'POINTS' ? { estimatePoints: item.estimate } : { estimateMinutes: item.estimate }) : {}),
                        ...(Object.keys(item.customFields).length > 0 ? { customFields: item.customFields } : {}),
                        ...(item.cycleRef ? { cycleId: required(cycleIds.get(item.cycleRef), 'CYCLE_MISSING') } : {}),
                        ...(item.milestoneRef ? { milestoneId: required(milestoneIds.get(item.milestoneRef), 'MILESTONE_MISSING') } : {}),
                    },
                    {
                        projected: 'all',
                        import: {
                            importId: row.id,
                            ...(placement ? { sortKey: keyAt(placement.base, null, placement.count, r.ordinal) } : {}),
                            ...(keep ? { keptNumber: ident.keyNumber! } : {}),
                            ...(item.createdAt ? { createdAt: item.createdAt } : {}),
                            ...(item.completedAt ? { completedAt: item.completedAt, startedAt: item.startedAt ?? item.createdAt ?? item.completedAt } : item.startedAt ? { startedAt: item.startedAt } : {}),
                        },
                    },
                );
                itemId = created.id;
                number = created.number;
                newEntities.push({ entityKind: 'WORK_ITEM', sourceEntityId: r.sourceEntityId, sourceKey: ident.sourceKey, islestoneId: created.id, importedVersion: created.version, contentHash: item.contentHash });
                written++;
                // The source's recorded changes, kept as data on the item (decision 730), never as transitions.
                (item.changes ?? []).forEach((c, ordinal) => {
                    changeRows.push({
                        workItemId: created.id,
                        workImportId: row.id,
                        occurredAt: c.at,
                        ordinal,
                        changeEncrypted: JSON.stringify({ who: c.who ? sanitizePlainText(c.who).slice(0, 200) : null, whoUserId: c.whoUserId, field: sanitizePlainText(c.field).slice(0, 200), from: c.from === null ? null : sanitizePlainText(c.from).slice(0, 1_000), to: c.to === null ? null : sanitizePlainText(c.to).slice(0, 1_000) }),
                    });
                });
                changes += item.changes?.length ?? 0;
                break;
            }
            default:
                break;
        }
        // A sub-item later in this chunk names this row as its parent.
        if (itemId) for (const name of ident.names) inChunk.set(name, itemId);
        outcomes.push({ ordinal: r.ordinal, outcome, code: r.code && PARENT_DROPPED.has(r.code) ? r.code : null });
        addCount(counts, 'WORK_ITEM', outcome);
        // The row's comments (decision 729): each once, by its record.
        for (const c of item.comments) {
            const kept = commentEntities.get(c.sourceEntityId);
            if (kept) {
                addCount(counts, 'COMMENT', 'UNCHANGED');
                // guardrail-allow: n+1 — one record per comment of the chunk's rows.
                await ImportedEntityRepository.touched(db, ctx, kept.id, row.id, {});
                continue;
            }
            const text = importedCommentItemText(adapter.label, c)!;
            const author = c.authorUserId && activePeople.has(c.authorUserId) ? c.authorUserId : systemUserId;
            if (c.authorUserId && author === systemUserId) peopleGone++;
            // guardrail-allow: n+1 — one comment per source comment through the comment path's core (decision 735).
            const comment = await addCommentInTx(db, ctx, { id: itemId!, projectId: project.id, number, project: { keyPrefix: project.keyPrefix } }, text, {
                importId: row.id,
                authorUserId: author,
                ...(c.at ? { createdAt: c.at } : {}),
            });
            newEntities.push({ entityKind: 'COMMENT', sourceEntityId: c.sourceEntityId, islestoneId: comment.id, importedVersion: null, contentHash: sha256(c.text) });
            addCount(counts, 'COMMENT', 'CREATED');
        }
    }
    // Every record in this transaction (rule 5): the unique key refuses a second.
    await ImportedEntityRepository.createMany(db, ctx, source, row.id, newEntities);
    await ImportedChangeRepository.createMany(db, ctx, changeRows);
    await ImportStagedRepository.setOutcomes(db, ctx, row.id, outcomes);
    return { counts, refused, peopleGone, lastOrdinal, written, changes };
}

/** A row the dry run planned that the write cannot find (a cycle or milestone gone since): the import stops (decision 767). */
function required(id: string | undefined, reason: string): string {
    if (!id) throw Object.assign(new Error(reason), { details: { reason } });
    return id;
}

/** The last chunk found nothing left: COMPLETED, audited, and the bells after the commit (decision 734). */
async function completeImport(ctx: RequestContext, row: WorkImportRow): Promise<Omit<ImportJobResult, 'importId'>> {
    const ended = await runInTenantContext(ctx, async (db) => {
        const locked = await WorkImportRepository.lock(db, ctx, row.id);
        if (!locked || locked.status !== 'IMPORTING') return null;
        const cursor = parseCursor(locked);
        const ok = await WorkImportRepository.claim(
            db,
            ctx,
            row.id,
            ['IMPORTING'],
            { status: 'COMPLETED', completedAt: new Date(), progressedAt: new Date(), cursorJson: { ...(cursor ?? { ordinal: 0 }), phase: 'done' } as object },
            { bump: true },
        );
        if (!ok) return null;
        const outcome = parseOutcome(locked.outcomeCountsJson);
        await logEvent(db, ctx, {
            action: 'WORK_IMPORT_COMPLETED',
            entityType: 'WorkImport',
            entityId: row.id,
            details: 'An import finished',
            detailsJson: { category: 'status_change', entityName: 'WorkImport', fromStatus: 'IMPORTING', toStatus: 'COMPLETED' },
            metadata: { counts: outcome?.counts ?? {} },
        });
        return locked;
    });
    if (!ended) return { outcome: 'skipped', rows: 0 };
    const outcome = parseOutcome(ended.outcomeCountsJson);
    await createImportEndedNotifications(ctx, {
        importId: row.id,
        userIds: [ended.startedByUserId, ended.actingUserId],
        outcome: {
            kind: 'COMPLETED',
            created: countOf(outcome?.counts, 'WORK_ITEM', 'CREATED'),
            updated: countOf(outcome?.counts, 'WORK_ITEM', 'UPDATED'),
            refused: countOf(outcome?.counts, 'WORK_ITEM', 'REFUSED'),
        },
    });
    return { outcome: 'done', rows: 0 };
}

// ─── Undo ──────────────────────────────────────────────────────────────────

/**
 * "Undo import" (decision 733): the items this import created, soft-deleted
 * under its one deletion group, 100 at a time, except those someone changed
 * since (their version moved) or gave a sub-item of their own, and every
 * parent of one kept, all listed as kept. A project the import created is
 * deleted when nothing of it is left live; its prefix stays spent. Re-runs
 * from the start after an interruption: what is deleted stays deleted.
 */
export async function processImportUndo(payload: { tenantId: string; importId: string }): Promise<ImportJobResult> {
    return runJob('import-undo', async () => {
        // Closed (rule 1): the chain stops here; the watchdog restarts it once imports open again.
        if (!isImportOpen()) return { importId: payload.importId, outcome: 'skipped', rows: 0 };
        const row = await readImportAsSystem(payload.tenantId, payload.importId);
        if (!row || row.status !== 'UNDOING' || !row.deletionId) return { importId: payload.importId, outcome: 'skipped', rows: 0 };
        const ctx = await resolveMemberContext({ tenantId: payload.tenantId, userId: row.actingUserId, job: 'import-undo', discriminator: row.id });
        if (!ctx) {
            await failImport(payload.tenantId, row.id, 'IMPORTER_GONE');
            return { importId: row.id, outcome: 'failed', rows: 0 };
        }
        if (ctx.appPermissions.admin.manage !== true || ctx.appPermissions.work_items.delete !== true) {
            await failImport(payload.tenantId, row.id, 'IMPORTER_REFUSED');
            return { importId: row.id, outcome: 'failed', rows: 0 };
        }
        try {
            const deleted = await undo(ctx, row);
            return { importId: row.id, outcome: 'done', rows: deleted };
        } catch (err) {
            logger.warn('import undo failed', { component: 'import', importId: row.id, error: err instanceof Error ? err.message : String(err) });
            await failImport(payload.tenantId, row.id, codeOf(err));
            return { importId: row.id, outcome: 'failed', rows: 0 };
        }
    });
}

async function undo(ctx: RequestContext, row: WorkImportRow): Promise<number> {
    const deletionId = row.deletionId!;
    // Read every item the import created, with its state now.
    const items: Array<{ entityId: string; id: string; parentId: string | null; projectId: string; changed: boolean; deleted: boolean }> = [];
    let after: string | null = null;
    for (;;) {
        const cursorId: string | null = after;
        // guardrail-allow: n+1 — the undo's walk, 100 records a page.
        const page = await runInTenantContext(ctx, async (db) => {
            const entities = await ImportedEntityRepository.firstWrittenBy(db, ctx, row.id, 'WORK_ITEM', cursorId, PLAN_PAGE);
            const states = new Map((await WorkItemRepository.importStates(db, ctx, await visibleProjects(ctx, db), entities.map((e) => e.islestoneId))).map((s) => [s.id, s]));
            return entities.map((e) => ({ e, s: states.get(e.islestoneId) }));
        });
        for (const { e, s } of page) {
            if (!s) continue;
            const deletedByThis = s.deletedAt !== null && s.deletionId === deletionId;
            items.push({ entityId: e.id, id: s.id, parentId: s.parentId, projectId: s.projectId, changed: !deletedByThis && s.deletedAt === null && s.version !== e.importedVersion, deleted: s.deletedAt !== null });
        }
        if (page.length < PLAN_PAGE) break;
        after = page[page.length - 1]!.e.id;
    }
    const mine = new Map(items.map((i) => [i.id, i]));
    // A live sub-item someone else made keeps its parent (and every parent above it).
    const keep = new Set(items.filter((i) => i.changed).map((i) => i.id));
    const liveIds = items.filter((i) => !i.deleted).map((i) => i.id);
    for (let i = 0; i < liveIds.length; i += PLAN_PAGE) {
        const slice = liveIds.slice(i, i + PLAN_PAGE);
        // guardrail-allow: n+1 — the live children of 100 items a read.
        const children = await runInTenantContext(ctx, async (db) => WorkItemRepository.liveChildrenOf(db, ctx, await visibleProjects(ctx, db), slice));
        for (const c of children) if (!mine.has(c.id) && c.parentId) keep.add(c.parentId);
    }
    const frontier = [...keep];
    while (frontier.length > 0) {
        const id = frontier.pop()!;
        const parent = mine.get(id)?.parentId;
        if (parent && mine.has(parent) && !keep.has(parent)) {
            keep.add(parent);
            frontier.push(parent);
        }
    }
    const toDelete = items.filter((i) => !i.deleted && !keep.has(i.id));
    let deleted = 0;
    for (let i = 0; i < toDelete.length; i += PLAN_PAGE) {
        const slice = toDelete.slice(i, i + PLAN_PAGE);
        // guardrail-allow: n+1 — one transaction per 100 deletions.
        deleted += await runInTenantContext(ctx, async (db) => {
            const locked = await WorkImportRepository.lock(db, ctx, row.id);
            if (!locked || locked.status !== 'UNDOING') return 0;
            const n = await softDeleteImportedItemsInTx(db, ctx, slice.map((s) => s.id), deletionId);
            await ImportedEntityRepository.markUndone(db, ctx, slice.map((s) => s.entityId), new Date());
            await WorkImportRepository.claim(db, ctx, row.id, ['UNDOING'], { progressedAt: new Date() });
            return n;
        }, CHUNK_TX);
    }
    const kept = items.filter((i) => !i.deleted && keep.has(i.id)).length;
    const alreadyDeleted = items.filter((i) => i.deleted).length;
    return runInTenantContext(ctx, async (db) => {
        const locked = await WorkImportRepository.lock(db, ctx, row.id);
        if (!locked || locked.status !== 'UNDOING') return deleted;
        // The project this import created, when nothing of it is left live.
        let projectDeleted = false;
        const [projectEntity] = await ImportedEntityRepository.findMany(db, ctx, sourceOf(row), 'PROJECT', [projectEntityIdOf(row)]);
        if (projectEntity && projectEntity.firstImportId === row.id && kept === 0) {
            const anyLive = await WorkItemRepository.countLiveInProject(db, ctx, projectEntity.islestoneId);
            if (anyLive === 0) {
                projectDeleted = await setImportedProjectDeletedInTx(db, ctx, projectEntity.islestoneId, true, row.id);
                if (projectDeleted) await ImportedEntityRepository.markUndone(db, ctx, [projectEntity.id], new Date());
            }
        }
        const cursor = parseCursor(locked) ?? { phase: 'undo' as const, ordinal: 0 };
        await WorkImportRepository.claim(
            db,
            ctx,
            row.id,
            ['UNDOING'],
            { status: 'UNDONE', undoneAt: new Date(), progressedAt: new Date(), cursorJson: { ...cursor, phase: 'undo', undo: { deleted: deleted + alreadyDeleted, kept, projectDeleted } } as object },
            { bump: true },
        );
        await logEvent(db, ctx, {
            action: 'WORK_IMPORT_UNDONE',
            entityType: 'WorkImport',
            entityId: row.id,
            details: 'An import was undone',
            detailsJson: { category: 'status_change', entityName: 'WorkImport', fromStatus: 'UNDOING', toStatus: 'UNDONE' },
            metadata: { deleted: deleted + alreadyDeleted, kept, projectDeleted, deletionId },
        });
        return deleted;
    });
}

// ─── The watchdog and the purge ────────────────────────────────────────────

/**
 * Every 15 minutes: an import whose chain has not moved for 30 minutes gets
 * its next step enqueued again, under the job id the chain uses (never a
 * second chain: BullMQ keeps one job per id, and each chunk checks the
 * cursor under the import's lock).
 */
export async function processImportWatchdog(options: { tenantId?: string; now?: Date } = {}): Promise<{ restarted: number }> {
    return runJob('import-watchdog', async () => {
        if (!isImportOpen()) return { restarted: 0 };
        const before = new Date((options.now ?? new Date()).getTime() - IMPORT_LIMITS.stuckMinutes * 60_000);
        const rows = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) => WorkImportRepository.stuckAcrossTenants(db, before, 500));
        let restarted = 0;
        for (const r of rows) {
            if (options.tenantId && r.tenantId !== options.tenantId) continue;
            const cursor = parseCursor(r);
            try {
                // guardrail-allow: n+1 — one enqueue per stuck import (one a workspace at most).
                if (r.status === 'CHECKING') await enqueue('import-dry-run', { tenantId: r.tenantId, importId: r.id }, { jobId: importJobId(r.id, 'dry') });
                // guardrail-allow: n+1 — as above.
                else if (r.status === 'UNDOING') await enqueue('import-undo', { tenantId: r.tenantId, importId: r.id }, { jobId: importJobId(r.id, 'undo') });
                // guardrail-allow: n+1 — as above.
                else await enqueueImportChunk(r.tenantId, r.id, cursor && cursor.phase === 'items' ? cursor.ordinal : -1);
                restarted++;
            } catch (err) {
                logger.warn('import watchdog enqueue failed', { component: 'import', importId: r.id, error: err instanceof Error ? err.message : String(err) });
            }
        }
        return { restarted };
    });
}

/**
 * Daily: the staged copy of an import that completed or was undone more than
 * 30 days ago, or was cancelled, is deleted (decision 731). An import left
 * before its start for 30 days is cancelled and its file deleted.
 */
export async function processImportStagedPurge(options: { tenantId?: string; now?: Date } = {}): Promise<{ purged: number; rows: number; abandoned: number }> {
    return runJob('import-staged-purge', async () => {
        const now = options.now ?? new Date();
        const before = new Date(now.getTime() - IMPORT_LIMITS.stagedDays * 86_400_000);
        const due = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) => WorkImportRepository.stagedDueAcrossTenants(db, before, 500));
        let purged = 0;
        let rows = 0;
        let abandoned = 0;
        for (const d of due) {
            if (options.tenantId && d.tenantId !== options.tenantId) continue;
            try {
                // guardrail-allow: n+1 — one workspace's import at a time, each in its own context.
                const sys = await buildTenantSystemJobContext({ tenantId: d.tenantId, job: 'import-staged-purge' });
                // guardrail-allow: n+1 — as above.
                const result = await runInTenantContext(sys, async (db) => {
                    const locked = await WorkImportRepository.lock(db, sys, d.id);
                    if (!locked || locked.stagedPurgedAt) return null;
                    const n = await ImportStagedRepository.deleteFor(db, sys, d.id);
                    const abandon: WorkImportStatus[] = ['MAPPING', 'CHECKED', 'FAILED'];
                    const left = locked.importStartedAt === null && abandon.includes(locked.status);
                    await WorkImportRepository.claim(db, sys, d.id, [locked.status], { stagedPurgedAt: now, csvFileId: null, ...(left ? { status: 'CANCELLED', failureCode: null } : {}) });
                    return { n, fileId: locked.csvFileId, left };
                });
                if (!result) continue;
                if (result.fileId) await deleteCsvFile(result.fileId);
                purged++;
                rows += result.n;
                if (result.left) abandoned++;
            } catch (err) {
                logger.warn('import staged purge failed', { component: 'import', importId: d.id, error: err instanceof Error ? err.message : String(err) });
            }
        }
        return { purged, rows, abandoned };
    });
}
