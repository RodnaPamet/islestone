/**
 * The change-notice collector (sub-phase 4.3a; ADR 0005 §4 as amended for
 * 4.3; owner decisions 427 and 437).
 *
 * Every writer of a table a live view shows records a content-free notice
 * into the collector of the transaction it writes in; nothing is published
 * inside the transaction. The transaction wrappers (`runInTenantContext`,
 * `runInTenantJobContext`, `withTenantDb`, so the jobs and the system user
 * too) open one collector per transaction, bound to its client, and:
 *
 *   1. before the commit, `resolveCollectedNotices` fills in what a writer
 *      did not know (a work item's project and version after an
 *      `updateMany`, a project's version, the item a review row belongs to
 *      through `ReviewRepository`'s resolver, the tree a page is in through
 *      `PageRepository`'s) with one statement per table or resolver, in the
 *      same transaction, so a notice carries what was committed;
 *   2. after the commit, `publishCollectedNotices` coalesces them (one notice
 *      per id and kind, the highest version; more than 50 item notices for
 *      one project become one `resync`), passes them through the
 *      workspace's rate (`notice-rate.ts`) and publishes them through the
 *      ONE publish function, `publishChangeNotices`.
 *
 * A rolled-back or thrown transaction publishes nothing: its collector is
 * dropped with it. `runInTenantReadContext` binds a refusing collector (a
 * read never records). A write through a client no wrapper bound (the global
 * client outside a transaction) publishes its complete notices at once, as
 * an autocommit has committed; anything else is counted `unbound` and
 * dropped. Recording never throws into the write it describes, except inside
 * a read context, which is a programming error.
 *
 * `tests/guards/change-notice-write-seam.test.ts` holds every repository and
 * bell writer of a noticed table to `recordNotice`.
 *
 * Server-only. Written fresh for Islestone.
 */
import { Prisma, type PrismaClient } from '@prisma/client';

import { logger } from '@/lib/observability/logger';
import { recordLiveNotices } from '@/lib/observability/metrics';
import {
    ChangeNoticeSchema,
    NOTICE_BATCH_MAX,
    publishChangeNotices,
    type ChangeNotice,
    type WorkItemPart,
} from '@/lib/collab/notices';

import { admitNotices } from './notice-rate';

// ─── Intents ─────────────────────────────────────────────────────────

/** A work-item notice whose project or version the writer may not know yet. */
export interface WorkItemIntent {
    kind: 'workItem';
    op: 'upsert' | 'delete';
    id: string;
    projectId?: string;
    fromProjectId?: string;
    version?: number;
}
export interface WorkItemOrderIntent { kind: 'workItemOrder'; id: string; projectId?: string }
export interface WorkItemPartIntent { kind: 'workItemPart'; id: string; part: WorkItemPart; projectId?: string }
export interface ProjectIntent { kind: 'project'; op: 'upsert' | 'delete'; id: string; version?: number }
/**
 * Reads, in the transaction, what some rows a write knows by id name (a
 * review row's item, a page's tree) and answers the intents they come to.
 * Each repository owns its resolver, so the SQL stays in the repository that
 * owns the table (the review seam, `tests/guards/review-response-seam.test.ts`).
 * One statement per resolver per transaction, whatever the number of writes.
 */
export type RowResolver = (db: { $queryRaw: PrismaClient['$queryRaw'] }, tenantId: string, keys: readonly string[]) => Promise<NoticeIntent[]>;

/**
 * A write that knows its rows but not what they belong to (2.8's rounds,
 * steps and reviewer rows; 4.1a's pages): resolved before the commit.
 */
export interface RowIntent { kind: 'rows'; resolve: RowResolver; keys: readonly string[] }

type IncompleteKind = 'workItem' | 'workItemOrder' | 'workItemPart' | 'project';
export type NoticeIntent =
    | Exclude<ChangeNotice, { kind: IncompleteKind }>
    | WorkItemIntent
    | WorkItemOrderIntent
    | WorkItemPartIntent
    | ProjectIntent
    | RowIntent;

/** Intents some rows come to, through the owning repository's resolver. */
export function rowNotices(resolve: RowResolver, keys: readonly string[]): RowIntent[] {
    return keys.length > 0 ? [{ kind: 'rows', resolve, keys: [...new Set(keys)] }] : [];
}

/** A `pageTree` notice of one known tree (`null`: the workspace's). */
export function pageTreeNotice(projectId: string | null): NoticeIntent {
    return projectId ? { kind: 'pageTree', projectId } : { kind: 'pageTree' };
}

/** `workItem` upserts or deletes of several items. */
export function itemNotices(op: 'upsert' | 'delete', ids: readonly string[], known: { projectId?: string } = {}): WorkItemIntent[] {
    return [...new Set(ids)].map((id) => ({ kind: 'workItem' as const, op, id, ...(known.projectId ? { projectId: known.projectId } : {}) }));
}

/** `workItemPart` notices of one part over several items. */
export function itemPartNotices(part: WorkItemPart, ids: readonly (string | null | undefined)[], known: { projectId?: string } = {}): WorkItemPartIntent[] {
    return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))].map((id) => ({
        kind: 'workItemPart' as const,
        id,
        part,
        ...(known.projectId ? { projectId: known.projectId } : {}),
    }));
}

/** `notification` notices for several people (the bell's, decision 426). */
export function notificationNotices(userIds: readonly string[]): NoticeIntent[] {
    return [...new Set(userIds)].map((userId) => ({ kind: 'notification' as const, userId }));
}

// ─── The collector ───────────────────────────────────────────────────

/** More intents than this in one transaction are counted and dropped; coalescing bounds what is published. */
export const NOTICE_INTENT_MAX = 20_000;

/** More item notices than this for one project in one transaction become one `resync` (decision 437). */
export const RESYNC_THRESHOLD = 50;

export class NoticeCollector {
    readonly intents: NoticeIntent[] = [];
    overflow = 0;
    resolved: ChangeNotice[] | null = null;
    /**
     * Work to run once the transaction has committed (sub-phase 5.1a, the
     * map's rule 1): an automation event recorded inside the transaction is
     * dispatched here, never before the commit and never after a rollback.
     */
    readonly afterCommit: Array<() => Promise<void> | void> = [];

    constructor(
        readonly tenantId: string,
        readonly mode: 'collect' | 'refuse' = 'collect',
    ) {}
}

const BOUND = new WeakMap<object, NoticeCollector>();

/** Open a collector bound to a transaction client (the wrappers in `db-context.ts`). */
export function openNoticeCollector(tx: object, tenantId: string): NoticeCollector {
    const collector = new NoticeCollector(tenantId);
    BOUND.set(tx, collector);
    return collector;
}

/** Bind a collector that refuses every record (`runInTenantReadContext`). */
export function refuseNotices(tx: object, tenantId: string): void {
    BOUND.set(tx, new NoticeCollector(tenantId, 'refuse'));
}

/** The collector bound to a client, if any (tests). */
export function collectorOf(db: unknown): NoticeCollector | undefined {
    return typeof db === 'object' && db !== null ? BOUND.get(db) : undefined;
}

/**
 * Record notices of a write into the collector of the transaction `db` belongs
 * to. Call it in the same function as the write, after it. Never throws for
 * a missing collector; throws in a read context.
 */
export function recordNotice(db: unknown, tenantId: string, ...intents: NoticeIntent[]): void {
    if (intents.length === 0) return;
    const collector = collectorOf(db);
    if (collector) {
        if (collector.mode === 'refuse') throw new Error('recordNotice: a read context records no change notice');
        if (collector.tenantId !== tenantId) {
            // Row-level security makes this unreachable; never publish a
            // notice on a workspace the transaction is not bound to.
            logger.warn('change notice for another workspace dropped', { component: 'change-notices' });
            for (const i of intents) recordLiveNotices(i.kind, 'dropped');
            return;
        }
        for (const intent of intents) {
            if (collector.intents.length >= NOTICE_INTENT_MAX) {
                collector.overflow++;
                recordLiveNotices(intent.kind, 'dropped');
                continue;
            }
            collector.intents.push(intent);
        }
        return;
    }
    // No wrapper bound this client. The global client outside a transaction
    // has committed already: publish what is complete.
    const autocommit = typeof db === 'object' && db !== null && typeof (db as { $transaction?: unknown }).$transaction === 'function';
    if (!autocommit) {
        for (const i of intents) recordLiveNotices(i.kind, 'unbound');
        return;
    }
    const complete: ChangeNotice[] = [];
    for (const intent of intents) {
        const parsed = ChangeNoticeSchema.safeParse(intent);
        if (parsed.success) complete.push(parsed.data);
        else recordLiveNotices(intent.kind, 'unbound');
    }
    void publishNotices(tenantId, complete);
}

/**
 * Run `fn` after the commit of the transaction `db` belongs to (sub-phase
 * 5.1a: the automation bus). Answers `false` when no collecting wrapper bound
 * `db` (an autocommit client, or a read context), so the caller does the work
 * at once. Never throws.
 */
export function deferAfterCommit(db: unknown, tenantId: string, fn: () => Promise<void> | void): boolean {
    const collector = collectorOf(db);
    if (!collector || collector.mode === 'refuse') return false;
    if (collector.tenantId !== tenantId) {
        logger.warn('after-commit work for another workspace dropped', { component: 'change-notices' });
        return true;
    }
    collector.afterCommit.push(fn);
    return true;
}

/**
 * After the commit: run the deferred work in the order it was recorded. Never
 * throws (the write has committed; each piece logs its own failure).
 */
export async function runAfterCommit(collector: NoticeCollector): Promise<void> {
    if (collector.mode === 'refuse') return;
    for (const fn of collector.afterCommit.splice(0)) {
        try {
            await fn();
        } catch (err) {
            logger.warn('after-commit work failed', {
                component: 'change-notices',
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
}

// ─── Before the commit: fill in what writers did not know ────────────

function needsItemRow(intent: NoticeIntent): intent is WorkItemIntent | WorkItemOrderIntent | WorkItemPartIntent {
    if (intent.kind === 'workItem') return intent.projectId === undefined || intent.version === undefined;
    if (intent.kind === 'workItemOrder' || intent.kind === 'workItemPart') return intent.projectId === undefined;
    return false;
}

/**
 * Resolve the collector's intents into notices, inside the transaction,
 * before it commits: at most one statement for work items and one for
 * projects, each by id in the bound workspace. An item or project no longer
 * there (a hard delete in the same transaction) drops its notice. Never
 * throws: a failed resolution publishes what was complete and logs.
 */
export async function resolveCollectedNotices(tx: { $queryRaw: PrismaClient['$queryRaw'] } | object, collector: NoticeCollector): Promise<void> {
    if (collector.mode === 'refuse' || collector.intents.length === 0) {
        collector.resolved = [];
        return;
    }
    const query = (tx as { $queryRaw?: PrismaClient['$queryRaw'] }).$queryRaw;
    // Rows first (review rows, pages): they name items or trees, which the item read then resolves.
    const intents = await expandRowIntents(tx, query, collector);
    // A project id another notice of the same item already names saves a read.
    const knownProject = new Map<string, string>();
    for (const i of intents) {
        if ((i.kind === 'workItem' || i.kind === 'workItemOrder' || i.kind === 'workItemPart') && i.projectId) knownProject.set(i.id, i.projectId);
    }
    const itemIds = new Set<string>();
    const projectIds = new Set<string>();
    for (const i of intents) {
        if (needsItemRow(i)) {
            if (i.kind === 'workItem' || !knownProject.has(i.id)) itemIds.add(i.id);
        } else if (i.kind === 'project' && i.version === undefined) projectIds.add(i.id);
    }

    const items = new Map<string, { projectId: string; version: number; deleted: boolean }>();
    const projects = new Map<string, number>();
    try {
        if (itemIds.size > 0 && query) {
            const ids = [...itemIds].slice(0, NOTICE_INTENT_MAX);
            const rows = await query.call(tx, Prisma.sql`
                SELECT "id", "projectId", "version", ("deletedAt" IS NOT NULL) AS "deleted"
                  FROM "WorkItem"
                 WHERE "tenantId" = ${collector.tenantId} AND "id" = ANY(${ids}::text[])`) as Array<{ id: string; projectId: string; version: number; deleted: boolean }>;
            for (const r of rows) items.set(r.id, { projectId: r.projectId, version: Number(r.version), deleted: r.deleted });
        }
        if (projectIds.size > 0 && query) {
            const ids = [...projectIds].slice(0, NOTICE_INTENT_MAX);
            const rows = await query.call(tx, Prisma.sql`
                SELECT "id", "version" FROM "Project" WHERE "tenantId" = ${collector.tenantId} AND "id" = ANY(${ids}::text[])`) as Array<{ id: string; version: number }>;
            for (const r of rows) projects.set(r.id, Number(r.version));
        }
    } catch (err) {
        logger.warn('change notices not resolved; their writes stand', {
            component: 'change-notices',
            error: err instanceof Error ? err.message : String(err),
        });
    }

    const out: ChangeNotice[] = [];
    const drop = (kind: string) => recordLiveNotices(kind, 'dropped');
    for (const i of intents) {
        switch (i.kind) {
            case 'workItem': {
                const row = items.get(i.id);
                const projectId = i.projectId ?? row?.projectId ?? knownProject.get(i.id);
                const version = i.version ?? row?.version;
                if (!projectId || version === undefined) { drop(i.kind); break; }
                // An upsert of a row now deleted is the delete it became.
                const op = i.op === 'upsert' && row?.deleted ? 'delete' : i.op;
                const fromProjectId = i.fromProjectId && i.fromProjectId !== projectId ? i.fromProjectId : undefined;
                out.push({ kind: 'workItem', op, id: i.id, projectId, ...(fromProjectId ? { fromProjectId } : {}), version });
                break;
            }
            case 'workItemOrder':
            case 'workItemPart': {
                const projectId = i.projectId ?? knownProject.get(i.id) ?? items.get(i.id)?.projectId;
                if (!projectId) { drop(i.kind); break; }
                out.push(i.kind === 'workItemOrder' ? { kind: 'workItemOrder', id: i.id, projectId } : { kind: 'workItemPart', id: i.id, projectId, part: i.part });
                break;
            }
            case 'project': {
                const version = i.version ?? projects.get(i.id);
                if (version === undefined) { drop(i.kind); break; }
                out.push({ kind: 'project', op: i.op, id: i.id, version });
                break;
            }
            case 'rows':
                // Expanded above; reached only when nothing could read them.
                break;
            default:
                out.push(i);
        }
    }
    collector.resolved = out;
}

/**
 * Replace each `rows` intent by what its repository's resolver reads the rows
 * to come to: one statement per resolver, its keys gathered across the
 * transaction. A failed read drops those notices and logs.
 */
async function expandRowIntents(
    tx: object,
    query: PrismaClient['$queryRaw'] | undefined,
    collector: NoticeCollector,
): Promise<NoticeIntent[]> {
    const byResolver = new Map<RowResolver, Set<string>>();
    for (const i of collector.intents) {
        if (i.kind !== 'rows') continue;
        const keys = byResolver.get(i.resolve) ?? new Set<string>();
        for (const k of i.keys) keys.add(k);
        byResolver.set(i.resolve, keys);
    }
    const rest = collector.intents.filter((i) => i.kind !== 'rows');
    if (byResolver.size === 0 || !query) return rest;
    const out: NoticeIntent[] = [...rest];
    const db = { $queryRaw: ((...args: Parameters<PrismaClient['$queryRaw']>) => query.apply(tx, args)) as PrismaClient['$queryRaw'] };
    for (const [resolve, keys] of byResolver) {
        try {
            // guardrail-allow: n+1 — one statement per resolver (review rows, pages), not per row.
            out.push(...(await resolve(db, collector.tenantId, [...keys])));
        } catch (err) {
            logger.warn('change notices of some rows not resolved; their writes stand', {
                component: 'change-notices',
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    return out;
}

// ─── After the commit: coalesce, rate, publish ───────────────────────

const ITEM_KINDS = new Set(['workItem', 'workItemOrder', 'workItemPart']);

function keyOf(n: ChangeNotice): string {
    switch (n.kind) {
        case 'access':
        case 'notification':
            return `${n.kind}:${n.userId}`;
        case 'page':
            return `page:${n.op}:${n.pageId}`;
        case 'workItem':
        case 'workItemOrder':
            return `${n.kind}:${n.id}`;
        case 'workItemPart':
            return `workItemPart:${n.id}:${n.part}`;
        case 'resync':
            return `resync:${n.projectId}`;
        case 'pageTree':
            return `pageTree:${n.projectId ?? ''}`;
        default:
            return `${n.kind}:${n.id}`;
    }
}

/**
 * One transaction's notices, coalesced (pure): one notice per id and kind
 * (the last operation, the highest version, a move's first project kept),
 * a `workItemOrder` dropped beside a `workItem` of the same item (its row
 * carries the order), and more than {@link RESYNC_THRESHOLD} item notices
 * for one project replaced by one `resync` of it (and of the projects its
 * moved items came from). Order of first appearance is kept.
 */
export function coalesceNotices(notices: readonly ChangeNotice[], threshold: number = RESYNC_THRESHOLD): ChangeNotice[] {
    const byKey = new Map<string, ChangeNotice>();
    for (const n of notices) {
        const key = keyOf(n);
        const prev = byKey.get(key);
        if (!prev) { byKey.set(key, n); continue; }
        if (n.kind === 'workItem' && prev.kind === 'workItem') {
            const fromProjectId = prev.fromProjectId ?? n.fromProjectId;
            const merged: ChangeNotice = {
                kind: 'workItem',
                op: n.op,
                id: n.id,
                projectId: n.projectId,
                version: Math.max(prev.version, n.version),
                ...(fromProjectId && fromProjectId !== n.projectId ? { fromProjectId } : {}),
            };
            byKey.set(key, merged);
        } else if (n.kind === 'project' && prev.kind === 'project') {
            byKey.set(key, { ...n, version: Math.max(prev.version, n.version) });
        } else {
            // The later operation is what the rows now say.
            byKey.set(key, n);
        }
    }
    let out = [...byKey.values()];
    const withRow = new Set(out.filter((n) => n.kind === 'workItem').map((n) => (n as { id: string }).id));
    out = out.filter((n) => !(n.kind === 'workItemOrder' && withRow.has(n.id)));

    const perProject = new Map<string, number>();
    for (const n of out) if (ITEM_KINDS.has(n.kind)) perProject.set((n as { projectId: string }).projectId, (perProject.get((n as { projectId: string }).projectId) ?? 0) + 1);
    const resynced = new Set(out.filter((n) => n.kind === 'resync').map((n) => (n as { projectId: string }).projectId));
    for (const [projectId, count] of perProject) if (count > threshold) resynced.add(projectId);
    if (resynced.size === 0) return out;

    const extra = new Set<string>();
    const kept: ChangeNotice[] = [];
    for (const n of out) {
        if (ITEM_KINDS.has(n.kind) && resynced.has((n as { projectId: string }).projectId)) {
            if (n.kind === 'workItem' && n.fromProjectId && !resynced.has(n.fromProjectId)) extra.add(n.fromProjectId);
            continue;
        }
        if (n.kind === 'resync') continue;
        kept.push(n);
    }
    for (const projectId of [...resynced, ...extra]) kept.push({ kind: 'resync', projectId });
    return kept;
}

function countByKind(notices: readonly { kind: string }[]): Map<string, number> {
    const m = new Map<string, number>();
    for (const n of notices) m.set(n.kind, (m.get(n.kind) ?? 0) + 1);
    return m;
}

async function publishNotices(tenantId: string, notices: readonly ChangeNotice[]): Promise<void> {
    if (notices.length === 0) return;
    const coalesced = coalesceNotices(notices);
    const before = countByKind(notices);
    const afterCoalesce = countByKind(coalesced);
    for (const [kind, n] of before) recordLiveNotices(kind, 'coalesced', n - (afterCoalesce.get(kind) ?? 0));
    const { admitted, dropped } = admitNotices(tenantId, coalesced);
    for (const [kind, n] of countByKind(dropped)) recordLiveNotices(kind, 'dropped', n);
    const batch = admitted.slice(0, NOTICE_BATCH_MAX);
    for (const [kind, n] of countByKind(admitted.slice(NOTICE_BATCH_MAX))) recordLiveNotices(kind, 'dropped', n);
    if (batch.length === 0) return;
    const ok = await publishChangeNotices(tenantId, batch);
    for (const [kind, n] of countByKind(batch)) recordLiveNotices(kind, ok ? 'published' : 'failed', n);
}

/**
 * After the commit: publish what the collector resolved. Never throws (the
 * write has committed; a notice is never needed for correctness).
 */
export async function publishCollectedNotices(collector: NoticeCollector): Promise<void> {
    if (collector.mode === 'refuse') return;
    const notices = collector.resolved ?? [];
    if (notices.length === 0) return;
    try {
        await publishNotices(collector.tenantId, notices);
    } catch (err) {
        logger.warn('change notices not published; the refresh and the revalidations catch up', {
            component: 'change-notices',
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
