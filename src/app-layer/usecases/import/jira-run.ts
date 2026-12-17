/**
 * The Jira import's jobs (sub-phase 5.5b; docs/imports.md, "Jira Cloud";
 * docs/porting/maps/5.5.md, "The flows" steps 3 and 4; owner decisions 726,
 * 730, 731, 735 and 736). The framework is 5.5a's (`import-run.ts`): the
 * same chain, cursor, chunks, counts and undo; this module adds what a Jira
 * source needs.
 *
 *   - The dry run first reads the source into the staged copy, a page of at
 *     most 100 issues at a time, each page's changelogs (bulk) and the
 *     comments the search did not carry, committed with its progress in the
 *     scope, so a stop, a limit or a restart resumes from the next page. A
 *     429 ends the job and enqueues it again after `Retry-After` (the worker
 *     never sleeps). A refused credential stops it `SOURCE_REFUSED` and marks
 *     the source.
 *   - It then plans as the CSV dry run does (parents first, the people, the
 *     counts), chooses which sprints become cycles, and stages each link
 *     (`RELATION`) and attachment (`ATTACHMENT`) after the items with its
 *     planned outcome, so the import's counts equal the dry run's (rule 3).
 *   - The import's project phase makes the cycles and milestones; the item
 *     chunks are 5.5a's (`jiraItemAdapter` plans an issue); then the
 *     relations under the graph lock, then the attachments, each fetched
 *     before its chunk's transaction and bound through 4.4's path.
 *
 * Written fresh for Islestone.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import type { ImportEntityKind, ImportEntityOutcome } from '@prisma/client';

import { logEvent } from '../../events/audit';
import { enqueue } from '../../jobs/queue';
import { importJobId } from '../../jobs/fan-out';
import { IntegrationAuthError, IntegrationRateLimitedError } from '../../integrations/http-errors';
import { downloadJiraAttachment, jiraSearchFields, readAllJiraComments, readJiraChangelogs, searchJiraIssues, type JiraConnection } from '../../integrations/providers/import/jira';
import { ImportDownloadTooLargeError } from '../../integrations/providers/import/provider-http';
import { CycleRepository } from '../../repositories/CycleRepository';
import { FileRepository } from '../../repositories/FileRepository';
import { ImportedEntityRepository, ImportStagedRepository, WorkImportRepository, type ImportedEntityRow, type WorkImportRow } from '../../repositories/ImportRepository';
import { LabelRepository } from '../../repositories/LabelRepository';
import { MilestoneRepository } from '../../repositories/MilestoneRepository';
import { ProjectRepository } from '../../repositories/ProjectRepository';
import { WorkItemRelationRepository } from '../../repositories/WorkItemRelationRepository';
import type { RequestContext } from '../../types';
import { CYCLE_MAX_DAYS, dayKey } from '../../domain/cycle';
import { bindUploadInTx, makePendingFileInTx, parentColumnsOf } from '../attachment-bind';
import { createImportedCycleInTx, cycleToday } from '../cycle';
import { tryReserveUploadInTx } from '../file-upload';
import { createImportedMilestoneInTx } from '../milestone';
import { inProjectSequenceQueue } from '../project-sequence-queue';
import { addImportedRelationInTx } from '../work-item-relations';
import { lockWorkItemGraph } from '../work-item-graph-lock';
import { inWorkItemGraphQueue } from '../work-item-graph-queue';
import { orderCsvRows, type CsvRowIdentity, type PlannedItem } from './csv-plan';
import { jiraConnectionOf, markImportSourceRefused, sourceFailureCode, touchImportSource } from './import-source';
import {
    CHUNK_TX,
    enqueueImportChunk,
    loadCatalogue,
    lockChain,
    matchPeople,
    peopleDecisions,
    predictPage,
    readAllStaged,
    REFUSAL_CODES,
    sourceOf,
    type Catalogue,
    type ChunkRow,
    type ImportJobResult,
    type ItemAdapter,
} from './import-run';
import {
    chooseSprintCycles,
    closesBlocksCycle,
    jiraAttachmentsOf,
    jiraIdentity,
    jiraPeople,
    jiraRelationsOf,
    planJiraIssue,
    stagedIssueOf,
    type JiraStagedAttachment,
    type JiraStagedIssue,
    type JiraStagedRelation,
} from './jira-plan';
import { parseJiraScope, parseOutcome, type ImportCursor, type JiraScope, type JiraStageProgress } from './work-import';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { ATTACHMENTS_PER_PARENT } from '@/lib/files/attachments';
import { fileCeilings, stagedUploadPath, uploadStagingRoot } from '@/lib/files/config';
import { effectiveLimits } from '@/lib/files/limits';
import { addCount, countOf, IMPORT_LIMITS, mergeCounts, normaliseCounts, parseCounts, type ImportCounts } from '@/lib/import/counts';
import { foldValue } from '@/lib/import/csv-mapping';
import type { JiraMapping } from '@/lib/import/jira-mapping';
import { logger } from '@/lib/observability/logger';
import { configuredStorageName } from '@/lib/storage';

const PLAN_PAGE = 100;
/** Attachments fetched for one chunk, at most (each streamed to the staging volume before the chunk's transaction). */
const ATTACHMENTS_PER_CHUNK = 10;

function sha256(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** A failure the import stops with (or `null`: the caller's own code applies). */
export function jiraFailureOf(err: unknown): string | null {
    const code = sourceFailureCode(err);
    if (code) return code;
    if (err instanceof ImportDownloadTooLargeError) return 'FILE_TOO_LARGE';
    const reason = (err as { reason?: unknown })?.reason;
    return typeof reason === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(reason) ? reason : null;
}

function refusal(reason: string): Error {
    return Object.assign(new Error(reason), { reason, details: { reason } });
}

async function connectionOf(ctx: RequestContext, row: WorkImportRow): Promise<JiraConnection> {
    if (!row.importSourceId) throw refusal('SOURCE_REMOVED');
    const conn = await runInTenantContext(ctx, (db) => jiraConnectionOf(db, ctx, row.importSourceId!));
    if (!conn) throw refusal('SOURCE_REMOVED');
    return conn;
}

/** A 429: the job ends and is enqueued again after the source's `Retry-After` (never a sleep in the worker). */
function waitFor(err: IntegrationRateLimitedError): number {
    return Math.min(3_600, Math.max(5, err.retryAfterSeconds ?? 60)) * 1_000;
}

/** A refused credential marks the source before the import stops `SOURCE_REFUSED`. */
async function onSourceError(ctx: RequestContext, row: WorkImportRow, err: unknown): Promise<void> {
    if (err instanceof IntegrationAuthError && row.importSourceId) await markImportSourceRefused(ctx.tenantId, row.importSourceId);
}

// ─── Reading the source ────────────────────────────────────────────────────

/**
 * Read the source into the staged copy, a page at a time, each page committed
 * with its progress. Returns the scope as staged, `'waiting'` after a 429
 * (the dry run is enqueued again), or `null` when the import moved on (it was
 * stopped or cancelled meanwhile).
 */
async function stageJira(ctx: RequestContext, row: WorkImportRow, scope: JiraScope): Promise<JiraScope | 'waiting' | null> {
    const conn = await connectionOf(ctx, row);
    const fields = jiraSearchFields(scope.catalogue.fields);
    const jql = scope.jql ?? `project = "${scope.catalogue.project.key}" ORDER BY key ASC`;
    let stage: JiraStageProgress = scope.stage ?? { pageToken: null, done: false, issues: 0, worklogs: 0, votes: 0, commentsBeyond: 0 };
    if (!scope.stage) await runInTenantContext(ctx, (db) => ImportStagedRepository.deleteFor(db, ctx, row.id));
    let current = scope;
    for (;;) {
        let staged: JiraStagedIssue[];
        let next: string | null;
        try {
            // guardrail-allow: n+1 — the source's pages, one at a time, each committed before the next.
            const page = await searchJiraIssues(conn, jql, fields, stage.pageToken);
            // guardrail-allow: n+1 — the page's changelogs in one bulk read.
            const changelogs = await readJiraChangelogs(conn, page.issues.map((i) => i.id));
            staged = [];
            for (const issue of page.issues) {
                const embedded = issue.fields.comment ?? { comments: [], total: 0 };
                const complete = (embedded.total ?? embedded.comments.length) <= embedded.comments.length;
                // guardrail-allow: n+1 — an issue whose comments the search did not carry, read by its own pages.
                const comments = complete ? { comments: embedded.comments, total: embedded.total ?? embedded.comments.length } : await readAllJiraComments(conn, issue.id);
                staged.push(stagedIssueOf(issue, scope.catalogue.fields, comments, changelogs.get(issue.id) ?? []));
            }
            next = page.nextPageToken;
        } catch (err) {
            if (err instanceof IntegrationRateLimitedError) {
                await enqueue('import-dry-run', { tenantId: ctx.tenantId, importId: row.id }, { jobId: importJobId(row.id, `dry-w${Date.now()}`), delay: waitFor(err) });
                return 'waiting';
            }
            await onSourceError(ctx, row, err);
            throw err;
        }
        const from = stage.issues;
        stage = {
            pageToken: next,
            done: next === null || staged.length === 0,
            issues: stage.issues + staged.length,
            worklogs: stage.worklogs + staged.reduce((n, s) => n + s.worklogs, 0),
            votes: stage.votes + staged.reduce((n, s) => n + s.votes, 0),
            commentsBeyond: stage.commentsBeyond + staged.reduce((n, s) => n + s.commentsBeyond, 0),
        };
        if (stage.issues > IMPORT_LIMITS.maxItems) throw refusal('IMPORT_SCOPE_TOO_LARGE');
        current = { ...current, stage };
        const scopeText = JSON.stringify(current);
        // guardrail-allow: n+1 — one transaction per page of the source.
        const ok = await runInTenantContext(ctx, async (db) => {
            const locked = await WorkImportRepository.lock(db, ctx, row.id);
            if (!locked || locked.status !== 'CHECKING') return false;
            await ImportStagedRepository.insertMany(
                db,
                ctx,
                row.id,
                staged.map((s, i) => {
                    const text = JSON.stringify({ ...s, seq: from + i });
                    return { ordinal: from + i, entityKind: 'WORK_ITEM' as const, sourceEntityId: `seq:${from + i}`, payloadEncrypted: text, contentHash: sha256(text) };
                }),
            );
            return WorkImportRepository.claim(db, ctx, row.id, ['CHECKING'], { scopeEncrypted: scopeText, stagedCount: stage.issues, progressedAt: new Date() });
        });
        if (!ok) return null;
        if (stage.done) break;
    }
    if (row.importSourceId) await touchImportSource(ctx, row.importSourceId);
    return current;
}

// ─── The dry run ───────────────────────────────────────────────────────────

interface IndexedIssue {
    id: string;
    seq: number;
    ident: CsvRowIdentity;
    issueId: string;
}

type PlannedOutcome = ImportEntityOutcome | 'REFUSED';

/**
 * A Jira dry run (decision 731): read the source (or carry on reading it),
 * then plan every issue, its links and its attachments, and count what the
 * import will do. Writes nothing of the workspace but the staged rows, the
 * people's suggestions and the counts.
 */
export async function jiraDryRun(ctx: RequestContext, row: WorkImportRow, mapping: JiraMapping): Promise<number | 'waiting'> {
    let scope = parseJiraScope(row);
    if (!scope.stage?.done) {
        const staged = await stageJira(ctx, row, scope);
        if (staged === 'waiting') return 'waiting';
        if (staged === null) return 0;
        scope = staged;
    }
    const total = scope.stage!.issues;
    if (total > IMPORT_LIMITS.maxItems) throw refusal('IMPORT_SCOPE_TOO_LARGE');
    // A dry run plans the links and attachments again, from the issues.
    await runInTenantContext(ctx, (db) => ImportStagedRepository.deleteKinds(db, ctx, row.id, ['RELATION', 'ATTACHMENT']));

    // Pass A: identities, people and sprints, in the source's order.
    const people = new Map<string, { written: string; email: string | null }>();
    const sprints = new Map<string, JiraStagedIssue['sprints'][number]>();
    const index = await readAllStaged<IndexedIssue, JiraStagedIssue & { seq: number }>(ctx, row.id, (r) => {
        for (const p of jiraPeople(r.payload)) if (!people.has(p.id)) people.set(p.id, { written: p.written, email: p.email });
        for (const s of r.payload.sprints) if (!sprints.has(s.id)) sprints.set(s.id, s);
        return { id: r.id, seq: r.payload.seq, ident: jiraIdentity(r.payload), issueId: r.payload.issueId };
    });
    index.sort((a, b) => a.seq - b.seq);
    await runInTenantContext(ctx, (db) => matchPeople(db, ctx, row, people));
    const order = orderCsvRows(index.map((r) => ({ sourceEntityId: r.ident.sourceEntityId, names: r.ident.names, parentRef: r.ident.parentRef, refused: false, keyNumber: r.ident.keyNumber })));
    const position = new Array<number>(index.length);
    order.order.forEach((i, ord) => {
        position[i] = ord;
    });
    await runInTenantContext(
        ctx,
        async (db) => {
            await ImportStagedRepository.reorder(db, ctx, row.id, index.map((r, i) => ({ id: r.id, ordinal: position[i]!, sourceEntityId: order.duplicate[i] ? `dup:${r.seq}` : r.ident.sourceEntityId })));
            await ImportStagedRepository.clearOutcomes(db, ctx, row.id);
        },
        { timeout: 120_000 },
    );

    // The sprints that become cycles: those this source made before (still there), then new ones that fit.
    const decisions = await runInTenantContext(ctx, (db) => peopleDecisions(db, ctx, row.id));
    const plannedCycles = await runInTenantContext(ctx, (db) => planCycles(db, ctx, row, mapping, [...sprints.values()]));
    scope = { ...scope, planned: { cycles: plannedCycles.cycles, milestones: [] } };
    const rowForCatalogue = { ...row, scopeEncrypted: JSON.stringify(scope) };
    const cat = await runInTenantContext(ctx, (db) => loadCatalogue(db, ctx, rowForCatalogue, mapping, decisions));

    // Pass B: each issue's plan, in the write order.
    const counts: ImportCounts = {};
    const refused: Record<string, number> = {};
    const notes: Record<string, number> = {};
    const keys = { kept: 0, renumbered: 0 };
    let blocking = 0;
    let changes = 0;
    let last = cat.lastNumber;
    const labels = new Map<string, string>();
    const notWritten = new Set<number>();
    const outcomeOf = new Map<string, PlannedOutcome>();
    const existingItem = new Map<string, string>();
    const relations: JiraStagedRelation[] = [];
    const attachments: JiraStagedAttachment[] = [];
    const versions = new Map<string, { versionId: string; name: string; releaseDate: string | null }>();
    const ignoredLinks = new Set<string>();
    if (mapping.target.kind === 'new') addCount(counts, 'PROJECT', !cat.projectEntity || !cat.project ? 'CREATED' : cat.projectDeleted ? 'RESTORED' : 'UNCHANGED');
    for (const c of plannedCycles.cycles) addCount(counts, 'CYCLE', plannedCycles.kept.has(c.sprintId) ? 'UNCHANGED' : 'CREATED');
    let from = 0;
    for (;;) {
        // guardrail-allow: n+1 — the plan's walk, 100 staged rows a page, each page's records read in one batch.
        const page = await runInTenantContext(ctx, (db) => ImportStagedRepository.page(db, ctx, row.id, from, PLAN_PAGE));
        if (page.length === 0) break;
        const codes: Array<{ ordinal: number; outcome: null; code: string | null }> = [];
        const planned: Array<{ ordinal: number; index: number; plan: PlannedItem; issue: JiraStagedIssue }> = [];
        for (const r of page) {
            const i = order.order[r.ordinal]!;
            const issue = JSON.parse(r.payloadEncrypted) as JiraStagedIssue;
            if (order.duplicate[i]) {
                codes.push({ ordinal: r.ordinal, outcome: null, code: 'DUPLICATE_ROW' });
                notWritten.add(i);
                continue;
            }
            const plan = planJiraIssue(issue, mapping, cat.pctx, r.sourceEntityId);
            if (!plan.ok) {
                codes.push({ ordinal: r.ordinal, outcome: null, code: plan.code });
                notWritten.add(i);
                outcomeOf.set(issue.issueId, 'REFUSED');
                continue;
            }
            const parent = order.parentOf[i] ?? null;
            const note = order.notes[i] ?? (parent !== null && notWritten.has(parent) ? 'PARENT_REFUSED' : null);
            codes.push({ ordinal: r.ordinal, outcome: null, code: note });
            planned.push({ ordinal: r.ordinal, index: i, plan: plan.item, issue });
        }
        const predicted = await runInTenantContext(ctx, (db) => predictPage(db, ctx, row, planned.map((x) => ({ sourceEntityId: `id:${x.issue.issueId}`, plan: x.plan }))));
        planned.forEach((x, k) => {
            const outcome = predicted.items[k]!;
            outcomeOf.set(x.issue.issueId, outcome);
            const entity = predicted.entities.get(`id:${x.issue.issueId}`);
            if (entity && outcome !== 'SKIPPED') existingItem.set(x.issue.issueId, entity.islestoneId);
            addCount(counts, 'WORK_ITEM', outcome);
            if (outcome === 'SKIPPED') {
                notWritten.add(x.index);
                addCount(counts, 'COMMENT', 'SKIPPED', x.plan.comments.length);
            } else {
                for (const c of x.plan.comments) addCount(counts, 'COMMENT', predicted.comments.has(c.sourceEntityId) ? 'UNCHANGED' : 'CREATED');
                if (x.plan.milestoneRef) {
                    const v = x.issue.versions.find((vv) => vv.id === x.plan.milestoneRef);
                    if (v && !versions.has(v.id)) versions.set(v.id, { versionId: v.id, name: v.name, releaseDate: v.releaseDate });
                }
            }
            if (outcome === 'CREATED') {
                changes += x.plan.changes?.length ?? 0;
                for (const l of x.plan.labels) if (!labels.has(foldValue(l))) labels.set(foldValue(l), l);
                if (cat.keepPrefix && x.issue.key.startsWith(`${cat.keepPrefix}-`)) {
                    const n = Number(x.issue.key.slice(cat.keepPrefix.length + 1));
                    if (n > last) {
                        last = n;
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
        for (const x of [...planned.map((p) => p.issue), ...page.filter((r) => !planned.some((p) => p.ordinal === r.ordinal)).map((r) => JSON.parse(r.payloadEncrypted) as JiraStagedIssue)]) {
            const linked = jiraRelationsOf(x, mapping);
            for (const id of linked.ignored) ignoredLinks.add(id);
            relations.push(...linked.relations);
            attachments.push(...jiraAttachmentsOf(x));
        }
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
    // Labels the created items name: an existing one is reused (decision 731).
    const existingLabels = await runInTenantContext(ctx, (db) => LabelRepository.list(db, ctx, { teamId: cat.teamId }));
    const liveLabels = new Set(existingLabels.map((l) => foldValue(l.name)));
    for (const folded of labels.keys()) addCount(counts, 'LABEL', liveLabels.has(folded) ? 'UNCHANGED' : 'CREATED');
    // Milestones the written items name (decision 726): this source's earlier one, or one of the same name, is kept.
    const milestones = [...versions.values()].sort((a, b) => (a.versionId < b.versionId ? -1 : 1));
    const milestoneOutcomes = await runInTenantContext(ctx, (db) => predictMilestones(db, ctx, row, cat, milestones));
    for (const o of milestoneOutcomes) addCount(counts, 'MILESTONE', o);

    // The links and attachments, staged after the items with their planned outcomes.
    const extra = await runInTenantContext(ctx, (db) => planExtras(db, ctx, row, relations, attachments, outcomeOf, existingItem));
    for (const e of extra.rows) {
        if (e.code) {
            refused[e.code] = (refused[e.code] ?? 0) + 1;
            addCount(counts, e.kind, 'REFUSED');
        } else addCount(counts, e.kind, e.outcome);
    }
    await runInTenantContext(ctx, (db) =>
        ImportStagedRepository.insertMany(
            db,
            ctx,
            row.id,
            extra.rows.map((e, i) => {
                const text = JSON.stringify(e.payload);
                return { ordinal: total + i, entityKind: e.kind, sourceEntityId: e.sourceEntityId, payloadEncrypted: text, contentHash: sha256(text), outcomeCode: e.code };
            }),
        ),
    );

    const summary = {
        counts: normaliseCounts(counts),
        refused,
        notes,
        keys,
        rows: total,
        blocking,
        changes,
        attachmentBytes: extra.bytes,
        notImported: { worklogs: scope.stage!.worklogs, votes: scope.stage!.votes, comments: scope.stage!.commentsBeyond, links: ignoredLinks.size },
    };
    const nextScope: JiraScope = { ...scope, planned: { cycles: plannedCycles.cycles, milestones } };
    const done = await runInTenantContext(ctx, async (db) => {
        const ok = await WorkImportRepository.claim(
            db,
            ctx,
            row.id,
            ['CHECKING'],
            { status: 'CHECKED', checkedAt: new Date(), progressedAt: new Date(), dryRunCountsJson: summary, scopeEncrypted: JSON.stringify(nextScope), stagedCount: total + extra.rows.length },
            { bump: true },
        );
        if (ok) {
            await logEvent(db, ctx, {
                action: 'WORK_IMPORT_DRY_RUN_COMPLETED',
                entityType: 'WorkImport',
                entityId: row.id,
                details: "An import's dry run finished",
                detailsJson: { category: 'status_change', entityName: 'WorkImport', fromStatus: 'CHECKING', toStatus: 'CHECKED' },
                metadata: { rows: total, created: countOf(summary.counts, 'WORK_ITEM', 'CREATED'), refused: countOf(summary.counts, 'WORK_ITEM', 'REFUSED'), blocking, sourceKind: 'JIRA' },
            });
        }
        return ok;
    });
    return done ? total : 0;
}

/**
 * Which sprints become cycles (decision 726): the sprints this source made
 * cycles of before (their cycle still there), then those `chooseSprintCycles`
 * fits among the target team's other cycles. Read when the dry run plans;
 * the project phase makes them.
 */
async function planCycles(
    db: PrismaTx,
    ctx: RequestContext,
    row: WorkImportRow,
    mapping: JiraMapping,
    sprints: JiraStagedIssue['sprints'],
): Promise<{ cycles: Array<{ sprintId: string; name: string; startsOn: string; endsOn: string }>; kept: Set<string> }> {
    let teamId: string | null = mapping.target.kind === 'new' ? mapping.target.teamId : null;
    if (mapping.target.kind === 'existing') teamId = (await ProjectRepository.getAny(db, ctx, mapping.target.projectId))?.teamId ?? null;
    if (!teamId || sprints.length === 0) return { cycles: [], kept: new Set() };
    const records = await ImportedEntityRepository.findMany(db, ctx, sourceOf(row), 'CYCLE', sprints.map((s) => `sprint:${s.id}`));
    const teamCycles = await CycleRepository.list(db, ctx, { teamId });
    const live = new Map(teamCycles.map((c) => [c.id, c]));
    const kept = new Set<string>();
    const cycles: Array<{ sprintId: string; name: string; startsOn: string; endsOn: string }> = [];
    const own = new Set<string>();
    for (const r of records) {
        const c = live.get(r.islestoneId);
        if (!c) continue;
        const sprintId = r.sourceEntityId.slice('sprint:'.length);
        kept.add(sprintId);
        own.add(c.id);
        cycles.push({ sprintId, name: c.name ?? sprintId, startsOn: dayKey(c.startsOn), endsOn: dayKey(c.endsOn) });
    }
    const others = teamCycles.filter((c) => !own.has(c.id)).map((c) => ({ startsOn: dayKey(c.startsOn), endsOn: dayKey(c.endsOn) }));
    const chosen = chooseSprintCycles(
        sprints.filter((s) => !kept.has(s.id)),
        [...others, ...cycles.map((c) => ({ startsOn: c.startsOn, endsOn: c.endsOn }))],
        dayKey(cycleToday()),
        CYCLE_MAX_DAYS,
    );
    return { cycles: [...cycles, ...chosen].sort((a, b) => (a.sprintId < b.sprintId ? -1 : 1)), kept };
}

async function predictMilestones(
    db: PrismaTx,
    ctx: RequestContext,
    row: WorkImportRow,
    cat: Catalogue,
    milestones: ReadonlyArray<{ versionId: string; name: string }>,
): Promise<ImportEntityOutcome[]> {
    if (milestones.length === 0) return [];
    const records = new Map((await ImportedEntityRepository.findMany(db, ctx, sourceOf(row), 'MILESTONE', milestones.map((m) => `version:${m.versionId}`))).map((e) => [e.sourceEntityId, e]));
    const out: ImportEntityOutcome[] = [];
    for (const m of milestones) {
        if (records.has(`version:${m.versionId}`)) {
            out.push('UNCHANGED');
            continue;
        }
        // guardrail-allow: n+1 — one name lookup per version the items name (at most the catalogue's 1,000).
        const named = cat.project ? await MilestoneRepository.idByName(db, ctx, cat.project.id, m.name.replace(/[\r\n\t]+/g, ' ').trim()) : null;
        out.push(named ? 'UNCHANGED' : 'CREATED');
    }
    return out;
}

interface ExtraRow {
    kind: Extract<ImportEntityKind, 'RELATION' | 'ATTACHMENT'>;
    sourceEntityId: string;
    payload: JiraStagedRelation | JiraStagedAttachment;
    code: string | null;
    outcome: ImportEntityOutcome;
}

/** The links' and attachments' planned outcomes (decisions 726 and 736; rules 15 and 20). */
async function planExtras(
    db: PrismaTx,
    ctx: RequestContext,
    row: WorkImportRow,
    relations: readonly JiraStagedRelation[],
    attachmentsRead: readonly JiraStagedAttachment[],
    outcomeOf: ReadonlyMap<string, PlannedOutcome>,
    existingItem: ReadonlyMap<string, string>,
): Promise<{ rows: ExtraRow[]; bytes: number }> {
    const source = sourceOf(row);
    const out: ExtraRow[] = [];
    const written = (issueId: string) => {
        const o = outcomeOf.get(issueId);
        return o !== undefined && o !== 'REFUSED' && o !== 'SKIPPED';
    };

    // Relations, once each by the link's id, in the order the issues gave them.
    const seen = new Set<string>();
    const unique = relations.filter((r) => (seen.has(r.linkId) ? false : (seen.add(r.linkId), true)));
    const records = new Set<string>();
    for (let i = 0; i < unique.length; i += PLAN_PAGE) {
        // guardrail-allow: n+1 — the links' records, 100 a read.
        for (const e of await ImportedEntityRepository.findMany(db, ctx, source, 'RELATION', unique.slice(i, i + PLAN_PAGE).map((r) => `link:${r.linkId}`))) records.add(e.sourceEntityId);
    }
    const blocks = new Map<string, string[]>();
    for (const r of unique) {
        const sourceEntityId = `link:${r.linkId}`;
        const push = (code: string | null, outcome: ImportEntityOutcome) => out.push({ kind: 'RELATION', sourceEntityId, payload: r, code, outcome });
        if (!outcomeOf.has(r.fromIssueId) || !outcomeOf.has(r.toIssueId)) push('LINK_OUTSIDE_IMPORT', 'REFUSED');
        else if (!written(r.fromIssueId) || !written(r.toIssueId)) push('LINK_END_NOT_IMPORTED', 'REFUSED');
        else if (records.has(sourceEntityId)) push(null, 'UNCHANGED');
        else if (r.type === 'BLOCKS' && closesBlocksCycle(blocks, r.fromIssueId, r.toIssueId)) push('WOULD_CYCLE', 'REFUSED');
        else {
            let exists = false;
            const a = existingItem.get(r.fromIssueId);
            const b = existingItem.get(r.toIssueId);
            if (a && b) {
                const [f, t] = r.type === 'RELATES' && !(a < b) ? [b, a] : [a, b];
                // guardrail-allow: n+1 — only a link both of whose items an earlier import wrote (an import again).
                exists = (await WorkItemRelationRepository.find(db, ctx, r.type, f, t)) !== null;
            }
            push(null, exists ? 'UNCHANGED' : 'CREATED');
        }
        if (r.type === 'BLOCKS' && out[out.length - 1]!.code === null) blocks.set(r.fromIssueId, [...(blocks.get(r.fromIssueId) ?? []), r.toIssueId]);
    }

    // Attachments: the workspace's switch, the store, its limits, the item's cap.
    const storage = configuredStorageName();
    const settings = await FileRepository.getSettings(db, ctx);
    const limits = effectiveLimits(fileCeilings(), settings);
    const usage = await FileRepository.getUsage(db, ctx);
    let room = limits.maxWorkspaceBytes - usage.byteCount - usage.reservedByteCount;
    const off = !storage || (settings !== null && !settings.attachmentsOn);
    // One row per attachment, whatever repeats the issues held.
    const seenFiles = new Set<string>();
    const attachments = attachmentsRead.filter((a) => (seenFiles.has(a.attachmentId) ? false : (seenFiles.add(a.attachmentId), true)));
    const attachmentRecords = new Set<string>();
    for (let i = 0; i < attachments.length; i += PLAN_PAGE) {
        // guardrail-allow: n+1 — the attachments' records, 100 a read.
        for (const e of await ImportedEntityRepository.findMany(db, ctx, source, 'ATTACHMENT', attachments.slice(i, i + PLAN_PAGE).map((a) => `attachment:${a.attachmentId}`))) attachmentRecords.add(e.sourceEntityId);
    }
    const held = await FileRepository.countListedByItems(db, ctx, [...new Set(attachments.map((a) => existingItem.get(a.issueId)).filter((x): x is string => !!x))]);
    const perItem = new Map<string, number>();
    let bytes = 0;
    for (const a of attachments) {
        const sourceEntityId = `attachment:${a.attachmentId}`;
        const push = (code: string | null, outcome: ImportEntityOutcome) => out.push({ kind: 'ATTACHMENT', sourceEntityId, payload: a, code, outcome });
        if (!written(a.issueId)) {
            push('ITEM_NOT_IMPORTED', 'REFUSED');
            continue;
        }
        if (attachmentRecords.has(sourceEntityId)) {
            push(null, 'UNCHANGED');
            continue;
        }
        const existing = existingItem.get(a.issueId);
        const count = perItem.get(a.issueId) ?? (existing ? (held.get(existing) ?? 0) : 0);
        const size = BigInt(a.size);
        if (off) push('ATTACHMENTS_OFF', 'REFUSED');
        else if (size <= 0n) push('FILE_EMPTY', 'REFUSED');
        else if (size > limits.maxFileBytes) push('FILE_TOO_LARGE', 'REFUSED');
        else if (count >= ATTACHMENTS_PER_PARENT) push('ATTACHMENTS_FULL', 'REFUSED');
        else if (size > room) push('FILE_LIMIT_REACHED', 'REFUSED');
        else {
            room -= size;
            bytes += a.size;
            perItem.set(a.issueId, count + 1);
            push(null, 'CREATED');
        }
    }
    return { rows: out, bytes };
}

// ─── The import ────────────────────────────────────────────────────────────

/** How the item chunk plans an issue (5.5a's chunk, a Jira payload). */
export function jiraItemAdapter(mapping: JiraMapping, cat: Catalogue): ItemAdapter {
    return {
        label: 'Jira',
        identity: (payload) => jiraIdentity(payload as JiraStagedIssue),
        plan: (payload, rowId) => planJiraIssue(payload as JiraStagedIssue, mapping, cat.pctx, rowId),
    };
}

/**
 * The project phase's Jira part (decision 726): the cycles of the sprints the
 * dry run chose and the milestones of the versions its items name, each once
 * by its record, in the project phase's transaction.
 */
export async function jiraProjectExtrasInTx(db: PrismaTx, ctx: RequestContext, row: WorkImportRow, projectId: string, counts: ImportCounts): Promise<void> {
    const scope = parseJiraScope(row);
    const planned = scope.planned ?? { cycles: [], milestones: [] };
    const project = await ProjectRepository.getAny(db, ctx, projectId);
    if (!project) throw refusal('PROJECT_NOT_FOUND');
    const source = sourceOf(row);
    if (planned.cycles.length > 0) {
        const records = new Map((await ImportedEntityRepository.findMany(db, ctx, source, 'CYCLE', planned.cycles.map((c) => `sprint:${c.sprintId}`))).map((e) => [e.sourceEntityId, e]));
        const live = new Map((await CycleRepository.list(db, ctx, { teamId: project.teamId! })).map((c) => [c.id, c]));
        for (const c of planned.cycles) {
            const sourceEntityId = `sprint:${c.sprintId}`;
            const record = records.get(sourceEntityId);
            if (record && live.has(record.islestoneId)) {
                // guardrail-allow: n+1 — one record per planned cycle (the sprints the dry run chose).
                await ImportedEntityRepository.touched(db, ctx, record.id, row.id, {});
                addCount(counts, 'CYCLE', 'UNCHANGED');
                continue;
            }
            // guardrail-allow: n+1 — one cycle per planned sprint, through the cycle's own rules.
            const cycle = await createImportedCycleInTx(db, ctx, { teamId: project.teamId!, name: c.name.slice(0, 200), startsOn: c.startsOn, endsOn: c.endsOn }, row.id);
            // guardrail-allow: n+1 — as above.
            if (record) await ImportedEntityRepository.touched(db, ctx, record.id, row.id, { islestoneId: cycle.id });
            // guardrail-allow: n+1 — as above.
            else await ImportedEntityRepository.createMany(db, ctx, source, row.id, [{ entityKind: 'CYCLE', sourceEntityId, islestoneId: cycle.id, contentHash: sha256(JSON.stringify(c)) }]);
            addCount(counts, 'CYCLE', 'CREATED');
        }
    }
    if (planned.milestones.length > 0) {
        const records = new Map((await ImportedEntityRepository.findMany(db, ctx, source, 'MILESTONE', planned.milestones.map((m) => `version:${m.versionId}`))).map((e) => [e.sourceEntityId, e]));
        for (const m of planned.milestones) {
            const sourceEntityId = `version:${m.versionId}`;
            const record = records.get(sourceEntityId);
            if (record) {
                // guardrail-allow: n+1 — one record per planned milestone.
                await ImportedEntityRepository.touched(db, ctx, record.id, row.id, {});
                addCount(counts, 'MILESTONE', 'UNCHANGED');
                continue;
            }
            // guardrail-allow: n+1 — one milestone per version the items name, through the milestone's own rules.
            const made = await createImportedMilestoneInTx(db, ctx, { id: project.id, keyPrefix: project.keyPrefix }, { name: m.name, dueDate: m.releaseDate }, row.id);
            // guardrail-allow: n+1 — as above.
            await ImportedEntityRepository.createMany(db, ctx, source, row.id, [{ entityKind: 'MILESTONE', sourceEntityId, islestoneId: made.id, contentHash: sha256(JSON.stringify(m)) }]);
            addCount(counts, 'MILESTONE', made.created ? 'CREATED' : 'UNCHANGED');
        }
    }
}

/** Move the chain past a chunk: its outcomes, its counts, the next ordinal (in the chunk's transaction). */
async function advance(
    db: PrismaTx,
    ctx: RequestContext,
    row: WorkImportRow,
    cursor: ImportCursor,
    locked: WorkImportRow,
    next: number,
    counts: ImportCounts,
    refused: Record<string, number>,
    outcomes: Array<{ ordinal: number; outcome: ImportEntityOutcome; code: string | null }>,
): Promise<void> {
    await ImportStagedRepository.setOutcomes(db, ctx, row.id, outcomes);
    const prior = parseOutcome(locked.outcomeCountsJson) ?? { counts: {}, refused: {}, peopleGone: 0 };
    const allRefused = { ...prior.refused };
    for (const [code, n] of Object.entries(refused)) allRefused[code] = (allRefused[code] ?? 0) + n;
    await WorkImportRepository.claim(db, ctx, row.id, ['IMPORTING'], {
        cursorJson: { ...cursor, phase: 'items', ordinal: next } satisfies ImportCursor as object,
        outcomeCountsJson: { ...prior, counts: normaliseCounts(mergeCounts(parseCounts(prior.counts), counts)), refused: allRefused },
        progressedAt: new Date(),
    });
}

/** The work items an earlier chunk wrote for these Jira issues, by issue id. */
async function itemsOfIssues(db: PrismaTx, ctx: RequestContext, row: WorkImportRow, issueIds: readonly string[]): Promise<Map<string, ImportedEntityRow>> {
    const rows = await ImportedEntityRepository.findMany(db, ctx, sourceOf(row), 'WORK_ITEM', [...new Set(issueIds)].map((id) => `id:${id}`));
    return new Map(rows.map((e) => [e.sourceEntityId.slice(3), e]));
}

/** A chunk of relations (rule 15): under the graph lock, each once by its record; an unforeseen refusal stops the import. */
export async function jiraRelationsChunk(ctx: RequestContext, row: WorkImportRow, cursor: ImportCursor, rows: readonly ChunkRow[]): Promise<Omit<ImportJobResult, 'importId'>> {
    const projectId = cursor.projectId!;
    const write = () =>
        runInTenantContext(
            ctx,
            async (db) => {
                const locked = await lockChain(db, ctx, row.id, 'items', cursor.ordinal);
                if (!locked) return null;
                await lockWorkItemGraph(db, ctx.tenantId);
                const source = sourceOf(row);
                const payloads = rows.map((r) => r.payload as JiraStagedRelation);
                const records = new Map((await ImportedEntityRepository.findMany(db, ctx, source, 'RELATION', rows.map((r) => r.sourceEntityId))).map((e) => [e.sourceEntityId, e]));
                const items = await itemsOfIssues(db, ctx, row, payloads.flatMap((p) => [p.fromIssueId, p.toIssueId]));
                const counts: ImportCounts = {};
                const refused: Record<string, number> = {};
                const outcomes: Array<{ ordinal: number; outcome: ImportEntityOutcome; code: string | null }> = [];
                const created: Array<{ entityKind: ImportEntityKind; sourceEntityId: string; islestoneId: string; contentHash: string }> = [];
                for (let i = 0; i < rows.length; i++) {
                    const r = rows[i]!;
                    const p = payloads[i]!;
                    if (r.code) {
                        outcomes.push({ ordinal: r.ordinal, outcome: 'REFUSED', code: r.code });
                        refused[r.code] = (refused[r.code] ?? 0) + 1;
                        addCount(counts, 'RELATION', 'REFUSED');
                        continue;
                    }
                    const record = records.get(r.sourceEntityId);
                    if (record) {
                        // guardrail-allow: n+1 — one record per relation of the chunk, at most 100.
                        await ImportedEntityRepository.touched(db, ctx, record.id, row.id, {});
                        outcomes.push({ ordinal: r.ordinal, outcome: 'UNCHANGED', code: null });
                        addCount(counts, 'RELATION', 'UNCHANGED');
                        continue;
                    }
                    const fromId = items.get(p.fromIssueId)?.islestoneId;
                    const toId = items.get(p.toIssueId)?.islestoneId;
                    if (!fromId || !toId) throw refusal('LINK_END_MISSING');
                    // guardrail-allow: n+1 — one relation per link through the relation's own rules, at most 100.
                    const rel = await addImportedRelationInTx(db, ctx, { type: p.type, fromId, toId }, row.id);
                    created.push({ entityKind: 'RELATION', sourceEntityId: r.sourceEntityId, islestoneId: rel.id, contentHash: sha256(JSON.stringify(p)) });
                    const outcome: ImportEntityOutcome = rel.existed ? 'UNCHANGED' : 'CREATED';
                    outcomes.push({ ordinal: r.ordinal, outcome, code: null });
                    addCount(counts, 'RELATION', outcome);
                }
                await ImportedEntityRepository.createMany(db, ctx, source, row.id, created);
                const next = rows[rows.length - 1]!.ordinal + 1;
                await advance(db, ctx, row, cursor, locked, next, counts, refused, outcomes);
                return { next, written: created.length };
            },
            CHUNK_TX,
        );
    const done = await inWorkItemGraphQueue(ctx.tenantId, () => inProjectSequenceQueue(ctx.tenantId, projectId, write));
    if (!done) return { outcome: 'skipped', rows: 0 };
    await enqueueImportChunk(ctx.tenantId, row.id, done.next);
    return { outcome: 'next', rows: done.written };
}

/**
 * A chunk of attachments (decision 736, rule 20): at most ten fetched from
 * the source onto the staging volume before the transaction (the content
 * route, then the one media hop), then reserved, made pending and bound to
 * their items through 4.4's path in it; the file check queued after the
 * commit. A refused reservation the dry run did not foresee stops the
 * import `FAILED` `FILE_LIMIT_REACHED` (decision 767).
 */
export async function jiraAttachmentsChunk(ctx: RequestContext, row: WorkImportRow, cursor: ImportCursor, all: readonly ChunkRow[]): Promise<Omit<ImportJobResult, 'importId'>> {
    // The run up to the tenth attachment to fetch; refused rows ride along.
    const rows: ChunkRow[] = [];
    let fetches = 0;
    for (const r of all) {
        if (!r.code) {
            if (fetches === ATTACHMENTS_PER_CHUNK) break;
            fetches++;
        }
        rows.push(r);
    }
    const storageName = configuredStorageName();
    const source = sourceOf(row);
    const records = await runInTenantContext(ctx, async (db) => new Map((await ImportedEntityRepository.findMany(db, ctx, source, 'ATTACHMENT', rows.map((r) => r.sourceEntityId))).map((e) => [e.sourceEntityId, e])));
    const toFetch = rows.filter((r) => !r.code && !records.has(r.sourceEntityId));
    const temps = new Map<string, { temp: string; bytes: bigint }>();
    const discard = async () => {
        for (const t of temps.values()) await rm(t.temp, { force: true });
    };
    if (toFetch.length > 0) {
        if (!storageName) throw refusal('ATTACHMENTS_OFF');
        const conn = await connectionOf(ctx, row);
        const settings = await runInTenantContext(ctx, (db) => FileRepository.getSettings(db, ctx));
        const limits = effectiveLimits(fileCeilings(), settings);
        await mkdir(uploadStagingRoot(), { recursive: true, mode: 0o700 });
        try {
            for (const r of toFetch) {
                const p = r.payload as JiraStagedAttachment;
                const temp = path.join(uploadStagingRoot(), `import-${randomUUID()}.part`);
                // guardrail-allow: n+1 — one download per attachment, at most ten a chunk.
                const bytes = await downloadJiraAttachment(conn, p.attachmentId, temp, limits.maxFileBytes);
                temps.set(r.sourceEntityId, { temp, bytes });
            }
        } catch (err) {
            await discard();
            if (err instanceof IntegrationRateLimitedError) {
                await enqueueImportChunk(ctx.tenantId, row.id, cursor.ordinal, { delay: waitFor(err), suffix: `w${Date.now()}` });
                return { outcome: 'waiting', rows: 0 };
            }
            await onSourceError(ctx, row, err);
            throw err;
        }
    }
    const moved: string[] = [];
    const queued: string[] = [];
    let result: { next: number; written: number } | null;
    try {
        result = await inProjectSequenceQueue(ctx.tenantId, cursor.projectId!, () =>
            runInTenantContext(
                ctx,
                async (db) => {
                    const locked = await lockChain(db, ctx, row.id, 'items', cursor.ordinal);
                    if (!locked) return null;
                    const items = await itemsOfIssues(db, ctx, row, rows.map((r) => (r.payload as JiraStagedAttachment).issueId));
                    const counts: ImportCounts = {};
                    const refused: Record<string, number> = {};
                    const outcomes: Array<{ ordinal: number; outcome: ImportEntityOutcome; code: string | null }> = [];
                    const created: Array<{ entityKind: ImportEntityKind; sourceEntityId: string; islestoneId: string; contentHash: string }> = [];
                    const now = new Date();
                    for (const r of rows) {
                        const p = r.payload as JiraStagedAttachment;
                        if (r.code) {
                            outcomes.push({ ordinal: r.ordinal, outcome: 'REFUSED', code: r.code });
                            refused[r.code] = (refused[r.code] ?? 0) + 1;
                            addCount(counts, 'ATTACHMENT', 'REFUSED');
                            continue;
                        }
                        const record = records.get(r.sourceEntityId);
                        if (record) {
                            // guardrail-allow: n+1 — one record per attachment of the chunk, at most 100.
                            await ImportedEntityRepository.touched(db, ctx, record.id, row.id, {});
                            outcomes.push({ ordinal: r.ordinal, outcome: 'UNCHANGED', code: null });
                            addCount(counts, 'ATTACHMENT', 'UNCHANGED');
                            continue;
                        }
                        const item = items.get(p.issueId);
                        const file = temps.get(r.sourceEntityId);
                        if (!item || !file) throw refusal('ITEM_NOT_IMPORTED');
                        // guardrail-allow: n+1 — one reservation per attachment, at most ten a chunk, under the usage row's lock.
                        const reserved = await tryReserveUploadInTx(
                            db,
                            ctx,
                            { parent: 'WORK_ITEM', workItemId: item.islestoneId, commentId: null, pageId: null, intakeRequestId: null, placement: 'LISTED', fileName: p.fileName, byteCount: file.bytes, completed: true },
                            now,
                        );
                        if (!reserved.ok) throw refusal(reserved.reason === 'TOO_LARGE' ? 'FILE_TOO_LARGE' : 'FILE_LIMIT_REACHED');
                        const target = stagedUploadPath(reserved.upload.id);
                        await rename(file.temp, target);
                        moved.push(target);
                        temps.delete(r.sourceEntityId);
                        // guardrail-allow: n+1 — as above.
                        const pending = await makePendingFileInTx(db, ctx, reserved.upload, storageName!, now);
                        if (!pending) throw refusal('WRITE_REFUSED');
                        // guardrail-allow: n+1 — as above.
                        const bound = await bindUploadInTx(db, ctx, {
                            storedFileId: pending.id,
                            createdByUserId: reserved.upload.uploadedByUserId,
                            fileName: reserved.upload.fileName,
                            parent: parentColumnsOf(reserved.upload),
                            fileCheck: pending.check,
                            byteCount: pending.byteCount,
                        });
                        queued.push(reserved.upload.id);
                        created.push({ entityKind: 'ATTACHMENT', sourceEntityId: r.sourceEntityId, islestoneId: bound.id, contentHash: sha256(JSON.stringify(p)) });
                        outcomes.push({ ordinal: r.ordinal, outcome: 'CREATED', code: null });
                        addCount(counts, 'ATTACHMENT', 'CREATED');
                    }
                    await ImportedEntityRepository.createMany(db, ctx, sourceOf(row), row.id, created);
                    const next = rows[rows.length - 1]!.ordinal + 1;
                    await advance(db, ctx, row, cursor, locked, next, counts, refused, outcomes);
                    return { next, written: created.length };
                },
                CHUNK_TX,
            ),
        );
    } catch (err) {
        // The transaction did not commit: every byte it moved goes with it.
        for (const m of moved) await rm(m, { force: true });
        queued.length = 0;
        await discard();
        throw err;
    }
    await discard();
    if (!result) {
        for (const m of moved) await rm(m, { force: true });
        return { outcome: 'skipped', rows: 0 };
    }
    for (const uploadId of queued) {
        // A failed enqueue is the check sweep's to heal: the file is PENDING and due.
        await enqueue('file-check', { tenantId: ctx.tenantId, uploadId }).catch((err: unknown) => {
            logger.warn('import: file check not queued; the sweep will take it', { component: 'import', uploadId, error: err instanceof Error ? err.name : 'unknown' });
        });
    }
    await enqueueImportChunk(ctx.tenantId, row.id, result.next);
    return { outcome: 'next', rows: result.written };
}

