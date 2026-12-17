/**
 * Imports: the person's acts and the reads (sub-phase 5.5a; docs/imports.md;
 * docs/porting/maps/5.5.md, "The flows"; owner decisions 724 to 740).
 *
 *   upload ─► MAPPING ─dry run─► CHECKING ─► CHECKED ─import─► IMPORTING ─► COMPLETED ─undo─► UNDOING ─► UNDONE
 *
 * Every act is an Owner's or Admin's (`admin.manage`), a person only, on the
 * import's version (`If-Match`), and claims the row with one conditional
 * write naming the statuses it starts from (`WorkImportRepository.claim`).
 * The dry run, the import's chunks and the undo are jobs (`import-run.ts`)
 * that act as the person who last started them, re-resolved each time.
 *
 * Written fresh for Islestone.
 */
import { randomUUID } from 'node:crypto';

import { Prisma, type WorkImportStatus } from '@prisma/client';

import { logEvent } from '../../events/audit';
import { enqueue } from '../../jobs/queue';
import { importJobId } from '../../jobs/fan-out';
import { mayImport } from '../../policies/import.policies';
import { visibleProjects } from '../../policies/project-visibility';
import {
    ImportedChangeRepository,
    ImportedEntityRepository,
    ImportPersonMatchRepository,
    ImportSourceRepository,
    ImportStagedRepository,
    WorkImportRepository,
    type WorkImportRow,
} from '../../repositories/ImportRepository';
import { MembershipRepository } from '../../repositories/MembershipRepository';
import { ProjectRepository } from '../../repositories/ProjectRepository';
import { TeamRepository } from '../../repositories/TeamRepository';
import { WorkItemTypeRepository } from '../../repositories/WorkItemTypeRepository';
import type { RequestContext } from '../../types';
import { loadReadableItem } from '../work-item-shared';
import { CSV_ROW_REFUSALS, type CsvStagedPayload } from './csv-plan';
import type { JiraStagedPayload } from './jira-plan';
import { CsvFileRefused, deleteCsvFile, inspectCsvFile, saveCsvUpload, type CsvFileShape } from './csv-source';
import { appendAuditEntryOrQueue } from '@/lib/audit';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { AppError, badRequest, ConflictError, forbidden, notFound } from '@/lib/errors/types';
import { countOf, IMPORT_LIMITS, parseCounts } from '@/lib/import/counts';
import { CsvMappingSchema, suggestColumns, type CsvMapping } from '@/lib/import/csv-mapping';
import { JiraMappingSchema, type JiraCatalogue, type JiraMapping } from '@/lib/import/jira-mapping';
import { isImportOpen, isJiraImportOpen } from '@/lib/import/switch';
import type {
    ImportDryRunSummary,
    ImportedChangeDto,
    ImportOutcomeSummary,
    ImportPersonDto,
    ImportStagedRowDto,
    WorkImportDto,
    WorkImportListItem,
    WorkImportViewer,
} from '@/lib/import/types';
import { neutraliseText, toCsv } from '@/lib/time/export';

// ─── Stored shapes ─────────────────────────────────────────────────────────

/** A CSV import's scope, stored encrypted (`WorkImport.scopeEncrypted`). */
export interface CsvScope {
    kind: 'csv';
    version: 1;
    fileName: string;
    sha256: string;
    shape: CsvFileShape;
    sample: string[][];
    columnValues: Record<string, string[]>;
    /** The values the dry run found, for the mapping's steps. */
    found?: { statuses: string[]; types: string[]; priorities: string[] };
}

/** Where a Jira dry run's reading of the source has reached (5.5b): resumed from it after a stop, a limit or a restart. */
export interface JiraStageProgress {
    /** The next page's token; null before the first page. */
    pageToken: string | null;
    done: boolean;
    issues: number;
    worklogs: number;
    votes: number;
    commentsBeyond: number;
}

/** A Jira import's scope, stored encrypted (5.5b): the site, the project, the filter and the catalogue read when it was made. */
export interface JiraScope {
    kind: 'jira';
    version: 1;
    site: string;
    cloudId: string;
    /** A JQL filter the dry run runs as given, never rewritten (the map's flow 1); null for the whole project. */
    jql: string | null;
    catalogue: JiraCatalogue;
    stage?: JiraStageProgress;
    /** The sprints the last dry run chose as cycles, and the versions its items name. */
    planned?: {
        cycles: Array<{ sprintId: string; name: string; startsOn: string; endsOn: string }>;
        milestones: Array<{ versionId: string; name: string; releaseDate: string | null }>;
    };
}

export type ImportScope = CsvScope | JiraScope;

/** `WorkImport.cursorJson`: where the chain is. */
export interface ImportCursor {
    phase: 'project' | 'items' | 'done' | 'undo';
    ordinal: number;
    projectId?: string | null;
    /**
     * The project's last live sort key when the items phase began (NULL: an
     * empty project). Every created row's key is planned from it by its
     * ordinal (`keyAt`), so a long import never appends key after key.
     */
    sortBase?: string | null;
    undo?: { deleted: number; kept: number; projectDeleted: boolean };
}

export function parseScope(row: Pick<WorkImportRow, 'scopeEncrypted'>): CsvScope {
    const parsed = JSON.parse(row.scopeEncrypted) as CsvScope;
    if (parsed.kind !== 'csv') throw new Error('Not a CSV import');
    return parsed;
}

export function parseAnyScope(row: Pick<WorkImportRow, 'scopeEncrypted'>): ImportScope {
    const parsed = JSON.parse(row.scopeEncrypted) as ImportScope;
    if (parsed.kind !== 'csv' && parsed.kind !== 'jira') throw new Error('Unknown import scope');
    return parsed;
}

export function parseJiraScope(row: Pick<WorkImportRow, 'scopeEncrypted'>): JiraScope {
    const parsed = parseAnyScope(row);
    if (parsed.kind !== 'jira') throw new Error('Not a Jira import');
    return parsed;
}

/** A CSV import's mapping (a Jira import's is `parseJiraMapping`'s). */
export function parseMapping(row: Pick<WorkImportRow, 'mappingEncrypted'>): CsvMapping | null {
    if (!row.mappingEncrypted) return null;
    const parsed = CsvMappingSchema.safeParse(JSON.parse(row.mappingEncrypted));
    return parsed.success ? parsed.data : null;
}

export function parseJiraMapping(row: Pick<WorkImportRow, 'mappingEncrypted'>): JiraMapping | null {
    if (!row.mappingEncrypted) return null;
    const parsed = JiraMappingSchema.safeParse(JSON.parse(row.mappingEncrypted));
    return parsed.success ? parsed.data : null;
}

/** The target of either kind's mapping (what the chain and the acts share). */
export function parseTargetMapping(row: Pick<WorkImportRow, 'mappingEncrypted' | 'sourceKind'>): CsvMapping | JiraMapping | null {
    return row.sourceKind === 'JIRA' ? parseJiraMapping(row) : parseMapping(row);
}

/**
 * The source identity of the project an import made (rule 5): a CSV file's
 * one project is `project`; a Jira import's is its Jira project's id, so two
 * projects of one site are two projects here.
 */
export function projectEntityIdOf(row: Pick<WorkImportRow, 'sourceKind' | 'scopeEncrypted'>): string {
    if (row.sourceKind !== 'JIRA') return 'project';
    return `project:${parseJiraScope(row).catalogue.project.id}`;
}

export function parseCursor(row: Pick<WorkImportRow, 'cursorJson'>): ImportCursor | null {
    const c = row.cursorJson as ImportCursor | null;
    return c && typeof c === 'object' && typeof c.ordinal === 'number' ? c : null;
}

export function parseDryRun(raw: unknown): Omit<ImportDryRunSummary, 'values'> | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    return {
        counts: parseCounts(r.counts),
        refused: (r.refused as Record<string, number>) ?? {},
        notes: (r.notes as Record<string, number>) ?? {},
        keys: (r.keys as { kept: number; renumbered: number }) ?? { kept: 0, renumbered: 0 },
        rows: typeof r.rows === 'number' ? r.rows : 0,
        blocking: typeof r.blocking === 'number' ? r.blocking : 0,
        ...(typeof r.changes === 'number' ? { changes: r.changes } : {}),
        ...(typeof r.attachmentBytes === 'number' ? { attachmentBytes: r.attachmentBytes } : {}),
        ...(r.notImported && typeof r.notImported === 'object' ? { notImported: r.notImported as Record<string, number> } : {}),
    };
}

export function parseOutcome(raw: unknown): ImportOutcomeSummary | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    return {
        counts: parseCounts(r.counts),
        refused: (r.refused as Record<string, number>) ?? {},
        peopleGone: typeof r.peopleGone === 'number' ? r.peopleGone : 0,
        ...(typeof r.changes === 'number' ? { changes: r.changes } : {}),
    };
}

// ─── Gates ─────────────────────────────────────────────────────────────────

/** Every route is a 404 while imports are closed (`IMPORTS`, the map's rule 1), whatever the key. */
export function assertImportsOpen(): void {
    if (!isImportOpen()) throw notFound('Not found');
}

/** Jira's own switch (`IMPORT_JIRA`, rule 1): closed, every Jira act is a 404. */
export function assertJiraImportsOpen(): void {
    if (!isJiraImportOpen()) throw notFound('Not found');
}

/**
 * `admin.manage` by the route, then a person (decision 724): an API key, an
 * agent, an automation or a job is refused with an audited 403.
 */
export async function assertCanImport(ctx: RequestContext): Promise<void> {
    assertImportsOpen();
    if (ctx.appPermissions.admin.manage !== true) throw forbidden('Imports are made by an Owner or an Admin.');
    if (!mayImport(ctx)) {
        await appendAuditEntryOrQueue({
            tenantId: ctx.tenantId,
            userId: ctx.userId,
            actorType: ctx.apiKeyId ? 'API_KEY' : 'USER',
            entity: 'WorkImport',
            entityId: 'imports',
            action: 'AUTHZ_DENIED',
            details: 'Import refused: not a person',
            detailsJson: { category: 'access', event: 'authz_denied', reason: 'NOT_A_PERSON', role: ctx.role },
            requestId: ctx.requestId,
            metadataJson: { role: ctx.role },
        });
        throw forbidden('Imports are made by the signed-in person, not by an API key, an agent or an automation.', { reason: 'NOT_A_PERSON' });
    }
}

function viewerOf(row: WorkImportRow, ctx: RequestContext): WorkImportViewer {
    const may = mayImport(ctx);
    const s = row.status;
    const undoOpen = s === 'COMPLETED' && row.completedAt !== null && Date.now() - row.completedAt.getTime() <= IMPORT_LIMITS.undoDays * 86_400_000;
    const started = row.importStartedAt !== null;
    return {
        setMapping: may && (s === 'MAPPING' || s === 'CHECKED' || (s === 'FAILED' && !started)),
        setPeople: may && (s === 'MAPPING' || s === 'CHECKED'),
        dryRun: may && row.mappingEncrypted !== null && (s === 'MAPPING' || s === 'CHECKED' || (s === 'FAILED' && !started)),
        import: may && s === 'CHECKED',
        stop: may && s === 'IMPORTING',
        resume: may && started && (s === 'STOPPED' || s === 'FAILED'),
        cancel: may && !started && (s === 'MAPPING' || s === 'CHECKED' || s === 'FAILED'),
        undo: may && undoOpen && ctx.appPermissions.work_items.delete === true,
        importAgain: may && (s === 'COMPLETED' || s === 'UNDONE'),
    };
}

/** A person's act on the import's version: the claim, or 409 with the import as it is. */
async function claimAct(
    db: PrismaTx,
    ctx: RequestContext,
    row: WorkImportRow,
    from: readonly WorkImportStatus[],
    version: number | undefined,
    data: Parameters<typeof WorkImportRepository.claim>[4],
    refusal: { message: string; reason: string },
): Promise<void> {
    if (version !== undefined && version !== row.version) {
        throw new ConflictError('The import has changed since you read it.', { reason: 'VERSION_CONFLICT', current: { version: row.version, status: row.status } });
    }
    if (!from.includes(row.status)) throw new ConflictError(refusal.message, { reason: refusal.reason, status: row.status });
    let ok: boolean;
    try {
        ok = await WorkImportRepository.claim(db, ctx, row.id, from, data, { version: row.version, bump: true });
    } catch (err) {
        // `WorkImport_one_in_progress`: one import of a workspace checks, imports or undoes at a time (rule 24).
        if (isUniqueViolation(err)) throw new ConflictError('Another import of this workspace is running. Wait for it to finish.', { reason: 'IMPORT_IN_PROGRESS' });
        throw err;
    }
    if (!ok) throw new ConflictError('The import has changed since you read it.', { reason: 'VERSION_CONFLICT' });
}

function isUniqueViolation(err: unknown): boolean {
    const e = err as { code?: string; message?: string };
    return e?.code === 'P2002' || /WorkImport_one_in_progress|unique constraint/i.test(e?.message ?? '');
}

async function loadImport(db: PrismaTx, ctx: RequestContext, id: string, lock = false): Promise<WorkImportRow> {
    const row = lock ? await WorkImportRepository.lock(db, ctx, id) : await WorkImportRepository.get(db, ctx, id);
    if (!row) throw notFound('Import not found');
    return row;
}

async function auditImport(db: PrismaTx, ctx: RequestContext, row: Pick<WorkImportRow, 'id'>, action: string, from: string | null, to: string, metadata: Record<string, unknown> = {}): Promise<void> {
    await logEvent(db, ctx, {
        action,
        entityType: 'WorkImport',
        entityId: row.id,
        details: `${action.replace(/_/g, ' ').toLowerCase()}`,
        detailsJson: { category: 'status_change', entityName: 'WorkImport', fromStatus: from, toStatus: to },
        metadata,
    });
}

// ─── The upload ────────────────────────────────────────────────────────────

/**
 * A CSV file (decision 739, the map's rule 22): written once to the staging
 * volume, its header and first rows read, a new import made in MAPPING with
 * the suggested columns. The file's SHA-256 is the source's identity (rule
 * 21), so the same file imported again finds its rows. "Import again" names
 * the earlier import, whose identity and mapping the new one takes.
 */
export async function createCsvImport(
    ctx: RequestContext,
    body: AsyncIterable<Uint8Array>,
    input: { fileName: string; previousImportId?: string | null },
): Promise<WorkImportDto> {
    await assertCanImport(ctx);
    const fileName = (input.fileName || 'import.csv').replace(/[\\/\u0000-\u001f]/g, '').slice(0, 200) || 'import.csv';
    let saved: Awaited<ReturnType<typeof saveCsvUpload>>;
    try {
        saved = await saveCsvUpload(body);
    } catch (err) {
        if (err instanceof CsvFileRefused) throw badRequest(refusalMessage(err.reason), { reason: err.reason });
        throw err;
    }
    let inspected: Awaited<ReturnType<typeof inspectCsvFile>>;
    let columnValues: Record<string, string[]>;
    try {
        inspected = await inspectCsvFile(saved.fileId, saved);
        columnValues = inspected.columnValues;
    } catch (err) {
        await deleteCsvFile(saved.fileId);
        if (err instanceof CsvFileRefused) throw badRequest(refusalMessage(err.reason), { reason: err.reason });
        throw err;
    }
    try {
        const id = await runInTenantContext(ctx, async (db) => {
            let previous: WorkImportRow | null = null;
            if (input.previousImportId) {
                previous = await loadImport(db, ctx, input.previousImportId);
                if (previous.sourceKind !== 'CSV' || (previous.status !== 'COMPLETED' && previous.status !== 'UNDONE')) {
                    throw new ConflictError('Only a completed or undone CSV import is imported again.', { reason: 'NOT_IMPORTABLE_AGAIN' });
                }
            } else {
                previous = await WorkImportRepository.latestOfSource(db, ctx, { sourceKind: 'CSV', sourceWorkspaceId: saved.sha256 }, '');
            }
            const scope: CsvScope = { kind: 'csv', version: 1, fileName, sha256: saved.sha256, shape: inspected.shape, sample: inspected.sample, columnValues };
            // The earlier import's mapping, when the file's columns are the same.
            let mapping: string | null = null;
            if (previous) {
                const prevMapping = parseMapping(previous);
                const prevScope = parseScope(previous);
                if (prevMapping && JSON.stringify(prevScope.shape.headers) === JSON.stringify(inspected.shape.headers)) mapping = JSON.stringify(prevMapping);
            }
            const row = await WorkImportRepository.create(db, ctx, {
                sourceKind: 'CSV',
                importSourceId: null,
                sourceWorkspaceId: previous ? previous.sourceWorkspaceId : saved.sha256,
                scopeEncrypted: JSON.stringify(scope),
                mappingEncrypted: mapping,
                csvFileId: saved.fileId,
                previousImportId: previous?.id ?? null,
            });
            await logEvent(db, ctx, {
                action: 'WORK_IMPORT_CREATED',
                entityType: 'WorkImport',
                entityId: row.id,
                details: 'Started a CSV import',
                detailsJson: { category: 'entity_lifecycle', entityName: 'WorkImport', operation: 'created' },
                metadata: { sourceKind: 'CSV', rows: inspected.shape.rowCount, bytes: inspected.shape.bytes, previousImportId: previous?.id ?? null },
            });
            return row.id;
        });
        return getWorkImport(ctx, id);
    } catch (err) {
        await deleteCsvFile(saved.fileId);
        throw err;
    }
}

const REFUSAL_MESSAGES: Record<string, string> = {
    IMPORT_CSV_FILE_EMPTY: 'The file is empty.',
    IMPORT_CSV_FILE_TOO_LARGE: 'The file is larger than 100 MB.',
    IMPORT_CSV_FILE_NOT_TEXT: 'The file is not a text file. Save it as CSV first.',
    IMPORT_CSV_ENCODING_MISMATCH: 'The file is not in the encoding it was read as.',
    IMPORT_CSV_UNTERMINATED_QUOTE: 'A quoted cell is never closed, so the rows after it cannot be read.',
    IMPORT_CSV_HEADER_EMPTY: 'The header row has an empty column name between named ones.',
    IMPORT_CSV_TOO_MANY_COLUMNS: 'The file has more than 1,000 columns.',
    IMPORT_CSV_TOO_MANY_ROWS: 'The file has more than 100,000 rows.',
    IMPORT_CSV_NO_ROWS: 'The file has a header and no rows.',
};

function refusalMessage(reason: string): string {
    return REFUSAL_MESSAGES[reason] ?? 'The file cannot be read.';
}

// ─── Reads ─────────────────────────────────────────────────────────────────

export async function listWorkImports(ctx: RequestContext): Promise<WorkImportListItem[]> {
    await assertCanImport(ctx);
    return runInTenantContext(ctx, async (db) => {
        const rows = await WorkImportRepository.list(db, ctx, 50);
        const people = new Map((await MembershipRepository.partiesOf(db, ctx, [...new Set(rows.map((r) => r.startedByUserId))])).map((p) => [p.userId, p.name]));
        return rows.map((r) => {
            const outcome = parseOutcome(r.outcomeCountsJson);
            let fileName: string | null = null;
            let jira: WorkImportListItem['jira'] = null;
            try {
                const scope = parseAnyScope(r);
                if (scope.kind === 'csv') fileName = scope.fileName;
                else jira = { site: scope.site, projectKey: scope.catalogue.project.key };
            } catch {
                fileName = null;
            }
            return {
                id: r.id,
                sourceKind: r.sourceKind,
                status: r.status,
                fileName,
                jira,
                createdAt: r.createdAt.toISOString(),
                completedAt: r.completedAt?.toISOString() ?? null,
                startedBy: { id: r.startedByUserId, name: people.get(r.startedByUserId) ?? null },
                created: countOf(outcome?.counts, 'WORK_ITEM', 'CREATED'),
                refused: countOf(outcome?.counts, 'WORK_ITEM', 'REFUSED'),
            };
        });
    });
}

async function toDto(db: PrismaTx, ctx: RequestContext, row: WorkImportRow): Promise<WorkImportDto> {
    const anyScope = parseAnyScope(row);
    const scope = anyScope.kind === 'csv' ? anyScope : null;
    const jiraScope = anyScope.kind === 'jira' ? anyScope : null;
    const mapping = scope ? parseMapping(row) : null;
    const jiraMapping = jiraScope ? parseJiraMapping(row) : null;
    const target = mapping?.target ?? jiraMapping?.target ?? null;
    const cursor = parseCursor(row);
    const dry = parseDryRun(row.dryRunCountsJson);
    const outcome = parseOutcome(row.outcomeCountsJson);
    const people = new Map(
        (await MembershipRepository.partiesOf(db, ctx, [...new Set([row.startedByUserId, row.actingUserId])])).map((p) => [p.userId, p.name]),
    );
    let project: WorkImportDto['project'] = null;
    const projectId = cursor?.projectId ?? (target?.kind === 'existing' ? target.projectId : null);
    if (projectId) {
        const p = await ProjectRepository.getAny(db, ctx, projectId);
        if (p) project = { id: p.id, keyPrefix: p.keyPrefix, name: p.name };
    }
    // A Jira import's chain also walks its links and attachments, staged after its issues (5.5b).
    const total = row.sourceKind === 'JIRA' ? row.stagedCount : (dry?.rows ?? row.stagedCount);
    const done = cursor && (row.status === 'IMPORTING' || row.status === 'STOPPED' || row.status === 'FAILED' || row.status === 'COMPLETED')
        ? Math.min(total, cursor.phase === 'done' ? total : cursor.phase === 'items' ? cursor.ordinal : 0)
        : null;
    const undoUntil = row.completedAt ? new Date(row.completedAt.getTime() + IMPORT_LIMITS.undoDays * 86_400_000).toISOString() : null;
    return {
        id: row.id,
        sourceKind: row.sourceKind,
        status: row.status,
        version: row.version,
        createdAt: row.createdAt.toISOString(),
        checkedAt: row.checkedAt?.toISOString() ?? null,
        importStartedAt: row.importStartedAt?.toISOString() ?? null,
        completedAt: row.completedAt?.toISOString() ?? null,
        undoneAt: row.undoneAt?.toISOString() ?? null,
        undoUntil,
        failureCode: row.failureCode,
        file: scope
            ? {
                  fileName: scope.fileName,
                  encoding: scope.shape.encoding,
                  encodingCertain: scope.shape.encodingCertain,
                  delimiter: scope.shape.delimiter,
                  headers: scope.shape.headers,
                  rowCount: scope.shape.rowCount,
                  bytes: scope.shape.bytes,
              }
            : null,
        sample: scope?.sample ?? [],
        columnValues: scope?.columnValues ?? {},
        suggested: scope ? suggestColumns(scope.shape.headers) : [],
        mapping,
        dryRun: dry ? { ...dry, values: scope?.found ?? { statuses: [], types: [], priorities: [] } } : null,
        outcome,
        progress: done === null ? null : { done, total },
        startedBy: { id: row.startedByUserId, name: people.get(row.startedByUserId) ?? null },
        actingUser: { id: row.actingUserId, name: people.get(row.actingUserId) ?? null },
        previousImportId: row.previousImportId,
        project,
        undoConfirmation: project?.keyPrefix ?? null,
        viewer: viewerOf(row, ctx),
        jira: jiraScope ? await jiraViewOf(db, ctx, row, jiraScope, jiraMapping) : null,
    };
}

async function jiraViewOf(db: PrismaTx, ctx: RequestContext, row: WorkImportRow, scope: JiraScope, mapping: JiraMapping | null): Promise<NonNullable<WorkImportDto['jira']>> {
    const source = row.importSourceId ? await ImportSourceRepository.get(db, ctx, row.importSourceId) : null;
    return {
        sourceId: row.importSourceId,
        sourceRemoved: !source || source.removedAt !== null,
        site: scope.site,
        jql: scope.jql,
        catalogue: scope.catalogue,
        mapping,
        staging: row.status === 'CHECKING' && scope.stage ? { issues: scope.stage.issues, done: scope.stage.done } : null,
    };
}

export async function getWorkImport(ctx: RequestContext, id: string): Promise<WorkImportDto> {
    await assertCanImport(ctx);
    return runInTenantContext(ctx, async (db) => toDto(db, ctx, await loadImport(db, ctx, id)));
}

export async function listImportPeople(ctx: RequestContext, id: string): Promise<ImportPersonDto[]> {
    await assertCanImport(ctx);
    return runInTenantContext(ctx, async (db) => {
        await loadImport(db, ctx, id);
        const rows = await ImportPersonMatchRepository.list(db, ctx, id, 5_000);
        return rows.map((r) => ({
            sourceUserId: r.sourceUserId,
            name: r.displayNameEncrypted,
            suggestedUserId: r.basis === 'EMAIL' && !r.decidedByUserId ? r.matchedUserId : null,
            matchedUserId: r.matchedUserId,
            basis: r.basis,
            decided: r.decidedByUserId !== null,
        }));
    });
}

/** The staged rows of one outcome (or the planned refusals), 100 a page, names decrypted for the reader. */
export async function listImportEntities(
    ctx: RequestContext,
    id: string,
    query: { outcome: string; after?: number },
): Promise<{ rows: ImportStagedRowDto[]; next: number | null }> {
    await assertCanImport(ctx);
    const outcome = query.outcome === 'PLANNED_REFUSED' ? 'PLANNED_REFUSED' : parseOutcomeParam(query.outcome);
    return runInTenantContext(ctx, async (db) => {
        const row = await loadImport(db, ctx, id);
        const mapping = row.sourceKind === 'JIRA' ? null : parseMapping(row);
        const titleAt = mapping?.columns.findIndex((c) => c.target === 'title') ?? -1;
        const page = await ImportStagedRepository.byOutcome(db, ctx, id, outcome, query.after ?? -1, 101, row.sourceKind === 'JIRA' ? JIRA_REFUSAL_CODES : CSV_ROW_REFUSALS);
        const rows = page.slice(0, 100).map((r) => {
            if (row.sourceKind === 'JIRA') {
                return { ordinal: r.ordinal, line: null, title: jiraStagedTitle(JSON.parse(r.payloadEncrypted) as JiraStagedPayload), outcome: r.outcome, code: r.outcomeCode };
            }
            const payload = JSON.parse(r.payloadEncrypted) as CsvStagedPayload;
            return {
                ordinal: r.ordinal,
                line: payload.line ?? null,
                title: titleAt >= 0 ? (payload.cells[titleAt] ?? '').slice(0, 200) : '',
                outcome: r.outcome,
                code: r.outcomeCode,
            };
        });
        return { rows, next: page.length > 100 ? rows[rows.length - 1]!.ordinal : null };
    });
}

/** The codes a Jira dry run plans as refusals (5.5b): an issue's as a CSV row's, a link's and an attachment's. */
export const JIRA_REFUSAL_CODES: readonly string[] = [
    ...CSV_ROW_REFUSALS,
    'LINK_OUTSIDE_IMPORT',
    'LINK_END_NOT_IMPORTED',
    'WOULD_CYCLE',
    'ITEM_NOT_IMPORTED',
    'ATTACHMENTS_OFF',
    'FILE_EMPTY',
    'FILE_TOO_LARGE',
    'FILE_LIMIT_REACHED',
    'ATTACHMENTS_FULL',
];

/** What a Jira staged row is called on the import's page: the issue's key and summary, a link, a file's name. */
export function jiraStagedTitle(p: JiraStagedPayload): string {
    if (p.kind === 'issue') return `${p.key} ${p.summary}`.slice(0, 200);
    if (p.kind === 'relation') return `${p.type === 'BLOCKS' ? 'Blocks' : 'Relates'}: ${p.fromIssueId} → ${p.toIssueId}`.slice(0, 200);
    return p.fileName.slice(0, 200);
}

function parseOutcomeParam(raw: string) {
    const known = ['CREATED', 'UPDATED', 'RESTORED', 'UNCHANGED', 'KEPT_EDITED', 'SKIPPED', 'REFUSED', 'FAILED'] as const;
    const hit = known.find((k) => k === raw);
    if (!hit) throw badRequest('Unknown outcome.');
    return hit;
}

/**
 * The refused rows as CSV (the map's `refused.csv`): the line, the code and
 * the row's cells, every text neutralised (3.4d's writer, `toCsv`); audited
 * `IMPORT_EXPORTED` with the count only.
 */
export async function refusedRowsCsv(ctx: RequestContext, id: string): Promise<{ fileName: string; body: string }> {
    await assertCanImport(ctx);
    return runInTenantContext(ctx, async (db) => {
        const row = await loadImport(db, ctx, id);
        const jira = row.sourceKind === 'JIRA';
        const header = jira ? ['Kind', 'Code', 'Title'] : ['Line', 'Code', ...parseScope(row).shape.headers];
        const done = row.importStartedAt !== null;
        const out: string[][] = [];
        let after = -1;
        for (let guard = 0; guard < 2_200; guard++) {
            // guardrail-allow: n+1 — a bounded walk of the refused rows, 100 a page (at most 100,000 rows and their links and files).
            const page = await ImportStagedRepository.byOutcome(db, ctx, id, done ? 'REFUSED' : 'PLANNED_REFUSED', after, 100, jira ? JIRA_REFUSAL_CODES : CSV_ROW_REFUSALS);
            for (const r of page) {
                if (jira) {
                    out.push([r.entityKind, r.outcomeCode ?? '', jiraStagedTitle(JSON.parse(r.payloadEncrypted) as JiraStagedPayload)]);
                    continue;
                }
                const payload = JSON.parse(r.payloadEncrypted) as CsvStagedPayload;
                out.push([String(payload.line), r.outcomeCode ?? '', ...payload.cells]);
            }
            if (page.length < 100) break;
            after = page[page.length - 1]!.ordinal;
        }
        await logEvent(db, ctx, {
            action: 'IMPORT_EXPORTED',
            entityType: 'WorkImport',
            entityId: id,
            details: 'Downloaded the refused rows of an import',
            detailsJson: { category: 'data_lifecycle', operation: 'exported', recordCount: out.length, model: 'ImportStagedEntity' },
        });
        const body = toCsv({
            header,
            rows: out.map((cells) => cells.map((c) => (c === '' ? { kind: 'empty' as const } : { kind: 'text' as const, value: neutraliseText(c) }))),
        });
        return { fileName: `refused-${id}.csv`, body };
    });
}

/** An item's imported changes (the Activity's "In Jira: …"), with the item's visibility, 100 a page. */
export async function listImportedChanges(ctx: RequestContext, workItemId: string, query: { after?: string } = {}): Promise<{ changes: ImportedChangeDto[]; next: string | null }> {
    if (ctx.appPermissions.work_items.view !== true) throw forbidden('Reading work items is not allowed.');
    return runInTenantContext(ctx, async (db) => {
        await loadReadableItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        let after: { occurredAt: Date; id: string } | null = null;
        if (query.after) {
            const [at, cid] = Buffer.from(query.after, 'base64url').toString('utf8').split('|');
            const when = new Date(at ?? '');
            if (!cid || Number.isNaN(when.getTime())) throw badRequest('Bad cursor.');
            after = { occurredAt: when, id: cid };
        }
        const rows = await ImportedChangeRepository.forItem(db, ctx, workItemId, after, 101);
        const source = await ImportedEntityRepository.sourceOfItem(db, ctx, workItemId);
        const changes = rows.slice(0, 100).map((r) => {
            const c = JSON.parse(r.changeEncrypted) as { who?: string | null; field?: string; from?: string | null; to?: string | null };
            return {
                id: r.id,
                occurredAt: r.occurredAt.toISOString(),
                who: c.who ?? null,
                field: c.field ?? '',
                from: c.from ?? null,
                to: c.to ?? null,
                sourceKind: source?.sourceKind ?? null,
            };
        });
        const last = rows.length > 100 ? rows[99]! : null;
        return { changes, next: last ? Buffer.from(`${last.occurredAt.toISOString()}|${last.id}`, 'utf8').toString('base64url') : null };
    });
}

/** The source key an item came with, for its header ("From CSV: ABC-12"). */
export async function importedSourceOfItem(ctx: RequestContext, workItemId: string): Promise<{ sourceKind: string; sourceKey: string | null } | null> {
    return runInTenantContext(ctx, async (db) => {
        await loadReadableItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        return ImportedEntityRepository.sourceOfItem(db, ctx, workItemId);
    });
}

// ─── Mapping and people ────────────────────────────────────────────────────

/**
 * Save the mapping (the map's flow 2), on the import's version: every column
 * a target, the target project one the person may write (or a new one with a
 * prefix the workspace never held), statuses to the target team's states,
 * types to live types. A saved mapping asks for a new dry run.
 */
export async function setImportMapping(ctx: RequestContext, id: string, raw: unknown, version: number | undefined): Promise<WorkImportDto> {
    await assertCanImport(ctx);
    const isJira = typeof raw === 'object' && raw !== null && (raw as { kind?: unknown }).kind === 'jira';
    if (isJira) assertJiraImportsOpen();
    const parsed = isJira ? JiraMappingSchema.safeParse(raw) : CsvMappingSchema.safeParse(raw);
    if (!parsed.success) throw badRequest('The mapping is not valid.', { reason: 'MAPPING_INVALID', issues: parsed.error.issues.slice(0, 20).map((i) => ({ path: i.path, message: i.message })) });
    const mapping: CsvMapping | JiraMapping = parsed.data;
    return runInTenantContext(ctx, async (db) => {
        const row = await loadImport(db, ctx, id, true);
        if ((row.sourceKind === 'JIRA') !== isJira) throw badRequest('The mapping is not valid.', { reason: 'MAPPING_INVALID' });
        if (!('kind' in mapping)) {
            const scope = parseScope(row);
            if (mapping.columns.length !== scope.shape.headers.length) throw badRequest('Map every column of the file.', { reason: 'MAPPING_INVALID' });
        } else {
            // Every status, type and link type named must be the project's (the catalogue read when the import was made).
            const catalogue = parseJiraScope(row).catalogue;
            const statuses = new Set(catalogue.statuses.map((x) => x.id));
            const types = new Set(catalogue.types.map((x) => x.id));
            const links = new Set(catalogue.linkTypes.map((x) => x.id));
            if (Object.keys(mapping.statuses).some((k) => !statuses.has(k)) || Object.keys(mapping.types).some((k) => !types.has(k)) || Object.keys(mapping.links).some((k) => !links.has(k))) {
                throw badRequest('The mapping names a status, type or link type the Jira project does not have.', { reason: 'MAPPING_INVALID' });
            }
        }
        if (row.importStartedAt !== null) throw new ConflictError('The mapping is changed only before the import starts.', { reason: 'IMPORT_STARTED' });
        await checkMappingTargets(db, ctx, row, mapping);
        await claimAct(db, ctx, row, ['MAPPING', 'CHECKED', 'FAILED'], version, { mappingEncrypted: JSON.stringify(mapping), status: 'MAPPING', failureCode: null, dryRunCountsJson: Prisma.DbNull }, {
            message: 'The mapping is changed only before the import starts.',
            reason: 'IMPORT_STARTED',
        });
        await auditImport(db, ctx, row, 'WORK_IMPORT_MAPPING_SET', row.status, 'MAPPING', {
            columns: 'kind' in mapping ? 0 : mapping.columns.length,
            statuses: Object.keys(mapping.statuses).length,
            types: Object.keys(mapping.types).length,
            ...('kind' in mapping ? { links: Object.keys(mapping.links).length } : {}),
        });
        return toDto(db, ctx, (await WorkImportRepository.get(db, ctx, id))!);
    });
}

async function checkMappingTargets(db: PrismaTx, ctx: RequestContext, row: WorkImportRow, mapping: CsvMapping | JiraMapping): Promise<void> {
    let teamId: string;
    if (mapping.target.kind === 'existing') {
        const project = await ProjectRepository.getVisible(db, ctx, await visibleProjects(ctx, db), mapping.target.projectId);
        if (!project || project.deletedAt) throw notFound('Project not found');
        if (project.archivedAt) throw new ConflictError('The project is archived and takes no import.', { reason: 'PROJECT_ARCHIVED' });
        teamId = project.teamId;
    } else {
        if (ctx.appPermissions.projects.create !== true) throw forbidden('Creating a project is not allowed.');
        if (!(await TeamRepository.getById(db, ctx, mapping.target.teamId))) throw notFound('Team not found');
        teamId = mapping.target.teamId;
        // A prefix the workspace held is never reused (ADR 0002 §4), unless this source's earlier import holds it.
        if (await ProjectRepository.prefixTaken(db, ctx, mapping.target.keyPrefix)) {
            const own = await ImportedEntityRepository.findMany(db, ctx, { sourceKind: row.sourceKind, sourceWorkspaceId: row.sourceWorkspaceId }, 'PROJECT', [projectEntityIdOf(row)]);
            const holder = await ProjectRepository.projectIdForPrefix(db, ctx, mapping.target.keyPrefix);
            if (!own[0] || !holder || holder.projectId !== own[0].islestoneId) {
                throw new ConflictError(`The key prefix ${mapping.target.keyPrefix} is or was used in this workspace; prefixes are never reused.`, { reason: 'KEY_PREFIX_TAKEN' });
            }
        }
    }
    const states = new Set((await TeamRepository.listStates(db, ctx, teamId)).filter((s) => !s.archivedAt).map((s) => s.id));
    for (const stateId of Object.values(mapping.statuses)) if (!states.has(stateId)) throw badRequest('A status is mapped to a state of another team.', { reason: 'MAPPING_INVALID' });
    const types = new Set((await WorkItemTypeRepository.list(db, ctx)).map((t) => t.id));
    for (const typeId of [mapping.defaultTypeId, ...Object.values(mapping.types)]) if (!types.has(typeId)) throw badRequest('A type is not a live work item type.', { reason: 'MAPPING_INVALID' });
    if (mapping.defaults.assigneeId) {
        const active = await MembershipRepository.listActiveUserIds(db, ctx, [mapping.defaults.assigneeId]);
        if (!active.has(mapping.defaults.assigneeId)) throw badRequest('The default assignee is not an active member.', { reason: 'MAPPING_INVALID' });
    }
}

/**
 * Confirm the people (decision 728): each source person a member (ACTIVE,
 * never a Guest) or Nobody. A suggestion is a decision only once confirmed.
 * Confirmed people ask for a new dry run, whose plan reads them.
 */
export async function setImportPeople(
    ctx: RequestContext,
    id: string,
    decisions: ReadonlyArray<{ sourceUserId: string; userId: string | null }>,
    version: number | undefined,
): Promise<WorkImportDto> {
    await assertCanImport(ctx);
    if (decisions.length > 5_000) throw badRequest('Too many people at once.');
    return runInTenantContext(ctx, async (db) => {
        const row = await loadImport(db, ctx, id, true);
        const chosen = [...new Set(decisions.flatMap((d) => (d.userId ? [d.userId] : [])))];
        const members = await MembershipRepository.activeMembershipsWithRoles(db, ctx, chosen);
        const eligible = new Set(members.filter((m) => m.role !== 'GUEST').map((m) => m.userId));
        for (const u of chosen) if (!eligible.has(u)) throw badRequest('A chosen person is not an active member.', { reason: 'NOT_A_MEMBER' });
        await claimAct(db, ctx, row, ['MAPPING', 'CHECKED'], version, { status: 'MAPPING' }, { message: 'People are matched only before the import starts.', reason: 'IMPORT_STARTED' });
        let decided = 0;
        for (const d of decisions) {
            // guardrail-allow: n+1 — one conditional write per decided person, at most 5,000 in one request.
            if (await ImportPersonMatchRepository.decide(db, ctx, id, d.sourceUserId, d.userId, d.userId ? 'CHOSEN' : 'NOBODY')) decided++;
        }
        await auditImport(db, ctx, row, 'WORK_IMPORT_PEOPLE_SET', row.status, 'MAPPING', { decided, matched: chosen.length });
        return toDto(db, ctx, (await WorkImportRepository.get(db, ctx, id))!);
    });
}

// ─── The acts ──────────────────────────────────────────────────────────────

/** "Start a dry run" (decision 731): the job reads the file (or the staged copy) and plans every row. */
export async function requestDryRun(ctx: RequestContext, id: string, version: number | undefined, opts: { fresh?: boolean } = {}): Promise<WorkImportDto> {
    await assertCanImport(ctx);
    const dto = await runInTenantContext(ctx, async (db) => {
        const row = await loadImport(db, ctx, id, true);
        if (row.sourceKind === 'JIRA') assertJiraImportsOpen();
        if (!row.mappingEncrypted) throw new ConflictError('Map the file\'s columns first.', { reason: 'MAPPING_MISSING' });
        if (row.importStartedAt !== null) throw new ConflictError('The import has started.', { reason: 'IMPORT_STARTED' });
        // "Start a new dry run" (the map's flow 3): a Jira import reads its source again from the first page.
        let fresh: Parameters<typeof WorkImportRepository.claim>[4] = {};
        if (opts.fresh && row.sourceKind === 'JIRA') {
            const scope = parseJiraScope(row);
            await ImportStagedRepository.deleteFor(db, ctx, id);
            fresh = { stagedCount: 0, scopeEncrypted: JSON.stringify({ ...scope, stage: undefined, planned: undefined } satisfies JiraScope) };
        }
        await claimAct(db, ctx, row, ['MAPPING', 'CHECKED', 'FAILED'], version, { status: 'CHECKING', actingUserId: ctx.userId, failureCode: null, progressedAt: new Date(), ...fresh }, {
            message: 'A dry run starts before the import does.',
            reason: 'IMPORT_STARTED',
        });
        await auditImport(db, ctx, row, 'WORK_IMPORT_DRY_RUN_STARTED', row.status, 'CHECKING', opts.fresh ? { fresh: true } : {});
        return toDto(db, ctx, (await WorkImportRepository.get(db, ctx, id))!);
    });
    await enqueue('import-dry-run', { tenantId: ctx.tenantId, importId: id }, { jobId: importJobId(id, 'dry') });
    return dto;
}

/**
 * "Import" (the map's flow 4): only after a dry run, with every person
 * decided and no open item missing a required field (decision 738), within
 * the item bound (decision 740). The chain starts as the person who asked.
 */
export async function startImport(ctx: RequestContext, id: string, version: number | undefined): Promise<WorkImportDto> {
    await assertCanImport(ctx);
    const dto = await runInTenantContext(ctx, async (db) => {
        const row = await loadImport(db, ctx, id, true);
        const dry = parseDryRun(row.dryRunCountsJson);
        if (row.status === 'CHECKED' && dry) {
            if (dry.blocking > 0) throw new ConflictError('Some open items miss a field their type requires. Map a value or give a default first.', { reason: 'FIELD_SET_UNMET', count: dry.blocking });
            if (dry.rows > IMPORT_LIMITS.maxItems) throw new AppError(`An import holds at most ${IMPORT_LIMITS.maxItems} items.`, 'UNPROCESSABLE_ENTITY', 422, true, { reason: 'IMPORT_SCOPE_TOO_LARGE', count: dry.rows });
            const people = await ImportPersonMatchRepository.list(db, ctx, id, 5_000);
            const undecided = people.filter((p) => !p.decidedByUserId).length;
            if (undecided > 0) throw new ConflictError('Confirm who each person of the file is first.', { reason: 'PEOPLE_UNDECIDED', count: undecided });
        }
        const cursor: ImportCursor = { phase: 'project', ordinal: 0, projectId: null };
        await claimAct(
            db,
            ctx,
            row,
            ['CHECKED'],
            version,
            { status: 'IMPORTING', actingUserId: ctx.userId, importStartedAt: new Date(), progressedAt: new Date(), cursorJson: cursor as object, outcomeCountsJson: { counts: {}, refused: {}, peopleGone: 0 } },
            { message: 'An import starts after its dry run.', reason: 'NOT_CHECKED' },
        );
        await auditImport(db, ctx, row, 'WORK_IMPORT_STARTED', row.status, 'IMPORTING', { rows: dry?.rows ?? 0 });
        return toDto(db, ctx, (await WorkImportRepository.get(db, ctx, id))!);
    });
    await enqueue('import-write', { tenantId: ctx.tenantId, importId: id, ordinal: -1 }, { jobId: importJobId(id, 'project') });
    return dto;
}

/** "Stop": the next chunk does not start (the map's flow 5). */
export async function stopImport(ctx: RequestContext, id: string, version: number | undefined): Promise<WorkImportDto> {
    await assertCanImport(ctx);
    return runInTenantContext(ctx, async (db) => {
        const row = await loadImport(db, ctx, id, true);
        await claimAct(db, ctx, row, ['IMPORTING'], version, { status: 'STOPPED', stoppedByUserId: ctx.userId }, { message: 'Only a running import is stopped.', reason: 'NOT_IMPORTING' });
        await auditImport(db, ctx, row, 'WORK_IMPORT_STOPPED', row.status, 'STOPPED');
        return toDto(db, ctx, (await WorkImportRepository.get(db, ctx, id))!);
    });
}

/**
 * "Resume" (the map's flow 5): from the cursor, as the person resuming, who
 * acts for the import from now on (audited). A chunk a failure interrupted
 * left nothing; the next starts at the same staged row.
 */
export async function resumeImport(ctx: RequestContext, id: string, version: number | undefined): Promise<WorkImportDto> {
    await assertCanImport(ctx);
    let next: ImportCursor | null = null;
    const dto = await runInTenantContext(ctx, async (db) => {
        const row = await loadImport(db, ctx, id, true);
        if (row.importStartedAt === null) throw new ConflictError('The import has not started. Start a dry run.', { reason: 'NOT_STARTED' });
        next = parseCursor(row);
        // An undo that failed resumes as an undo.
        const to: WorkImportStatus = next?.phase === 'undo' ? 'UNDOING' : 'IMPORTING';
        if (to === 'UNDOING' && ctx.appPermissions.work_items.delete !== true) throw forbidden('Deleting work items is not allowed.');
        await claimAct(db, ctx, row, ['STOPPED', 'FAILED'], version, { status: to, actingUserId: ctx.userId, failureCode: null, progressedAt: new Date() }, {
            message: 'Only a stopped or failed import is resumed.',
            reason: 'NOT_RESUMABLE',
        });
        await auditImport(db, ctx, row, 'WORK_IMPORT_RESUMED', row.status, to, { resumedByUserId: ctx.userId, previousActorUserId: row.actingUserId });
        return toDto(db, ctx, (await WorkImportRepository.get(db, ctx, id))!);
    });
    const c = next as ImportCursor | null;
    if (c?.phase === 'undo') {
        await enqueue('import-undo', { tenantId: ctx.tenantId, importId: id }, { jobId: importJobId(id, `undor${Date.now()}`) });
        return dto;
    }
    const ordinal = c && c.phase === 'items' ? c.ordinal : -1;
    await enqueue('import-write', { tenantId: ctx.tenantId, importId: id, ordinal }, { jobId: importJobId(id, `${ordinal < 0 ? 'project' : ordinal}r${Date.now()}`) });
    return dto;
}

/** "Cancel" before importing: the staged copy and the file deleted at once (decision 731). */
export async function cancelImport(ctx: RequestContext, id: string, version: number | undefined): Promise<WorkImportDto> {
    await assertCanImport(ctx);
    let fileId: string | null = null;
    const dto = await runInTenantContext(ctx, async (db) => {
        const row = await loadImport(db, ctx, id, true);
        if (row.importStartedAt !== null) throw new ConflictError('An import that has started is stopped or undone, not cancelled.', { reason: 'IMPORT_STARTED' });
        fileId = row.csvFileId;
        await claimAct(db, ctx, row, ['MAPPING', 'CHECKED', 'FAILED'], version, { status: 'CANCELLED', csvFileId: null, stagedPurgedAt: new Date(), failureCode: null }, {
            message: 'Only an import that has not started is cancelled.',
            reason: 'IMPORT_STARTED',
        });
        await ImportStagedRepository.deleteFor(db, ctx, id);
        await ImportPersonMatchRepository.replace(db, ctx, id, []);
        await auditImport(db, ctx, row, 'WORK_IMPORT_CANCELLED', row.status, 'CANCELLED');
        return toDto(db, ctx, (await WorkImportRepository.get(db, ctx, id))!);
    });
    if (fileId) await deleteCsvFile(fileId);
    return dto;
}

/**
 * "Undo import" (decision 733), within 30 days of completion, with a typed
 * confirmation (the project's key prefix): the import's created items are
 * soft-deleted as one group, kept and listed where someone changed them.
 */
export async function undoImport(ctx: RequestContext, id: string, input: { confirmation: string }, version: number | undefined): Promise<WorkImportDto> {
    await assertCanImport(ctx);
    if (ctx.appPermissions.work_items.delete !== true) throw forbidden('Deleting work items is not allowed.');
    const dto = await runInTenantContext(ctx, async (db) => {
        const row = await loadImport(db, ctx, id, true);
        const current = await toDto(db, ctx, row);
        if (!current.viewer.undo) {
            if (row.status === 'COMPLETED') throw new ConflictError('An import is undone within 30 days of completing.', { reason: 'UNDO_EXPIRED' });
        }
        if (!current.undoConfirmation || input.confirmation.trim().toUpperCase() !== current.undoConfirmation) {
            throw badRequest('Type the project\'s key to confirm.', { reason: 'CONFIRMATION_MISMATCH' });
        }
        const cursor: ImportCursor = { ...(parseCursor(row) ?? { phase: 'done', ordinal: 0 }), phase: 'undo', undo: { deleted: 0, kept: 0, projectDeleted: false } };
        await claimAct(
            db,
            ctx,
            row,
            ['COMPLETED'],
            version,
            { status: 'UNDOING', actingUserId: ctx.userId, undoneByUserId: ctx.userId, deletionId: randomUUID(), cursorJson: cursor as object, progressedAt: new Date() },
            { message: 'Only a completed import is undone.', reason: 'NOT_COMPLETED' },
        );
        await auditImport(db, ctx, row, 'WORK_IMPORT_UNDO_STARTED', row.status, 'UNDOING');
        return toDto(db, ctx, (await WorkImportRepository.get(db, ctx, id))!);
    });
    await enqueue('import-undo', { tenantId: ctx.tenantId, importId: id }, { jobId: importJobId(id, 'undo') });
    return dto;
}

/** Whether the workspace has an import in progress (Settings' notice). */
export function isInProgress(status: WorkImportStatus): boolean {
    return status === 'CHECKING' || status === 'IMPORTING' || status === 'UNDOING';
}
