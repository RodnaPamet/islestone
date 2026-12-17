/**
 * Automation executions, execution limits and the items a rule created
 * (sub-phase 5.1a; docs/porting/maps/5.1.md, "The model" and "Loops, floods
 * and failing actions").
 *
 * An execution is written only by the engine (the dispatchers and the
 * watchdog), by a person's cancel and by the purge (the map's rule 11). Its
 * states move one way: PENDING → RUNNING → SUCCEEDED, FAILED or TIMED_OUT;
 * PENDING or RUNNING → CANCELLED; SKIPPED is written at insert. Every move
 * names the state it leaves, so a cancel and a settle never overwrite each
 * other (inflect's `recordCompletionIfRunning`).
 *
 * Copied from inflect-compliance `src/app-layer/automation/AutomationExecutionRepository.ts`
 * at 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1): the insert-to-claim
 * and the conditional settle kept; `errorMessage` became `failureReason` (a
 * closed code) and `failureDetail` (ADR 0006 bans "Message"); the cascade's
 * columns, the limits and the created-item records added.
 */
import type { AutomationExecutionCause, AutomationExecutionStatus, Prisma } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';

const EXECUTION_SELECT = {
    id: true,
    tenantId: true,
    ruleId: true,
    ruleVersion: true,
    triggerEvent: true,
    entityType: true,
    entityId: true,
    idempotencyKey: true,
    rootExecutionId: true,
    sourceExecutionId: true,
    depth: true,
    triggeredBy: true,
    triggeredByUserId: true,
    status: true,
    failureReason: true,
    failureDetail: true,
    outcomeJson: true,
    payloadJson: true,
    startedAt: true,
    finishedAt: true,
    createdAt: true,
} satisfies Prisma.AutomationExecutionSelect;

export type AutomationExecutionRow = Prisma.AutomationExecutionGetPayload<{ select: typeof EXECUTION_SELECT }>;

export interface ExecutionInsert {
    ruleId: string;
    ruleVersion: number;
    triggerEvent: string;
    entityType: string;
    entityId: string;
    idempotencyKey: string;
    rootExecutionId: string | null;
    sourceExecutionId: string | null;
    depth: number;
    triggeredBy: AutomationExecutionCause;
    triggeredByUserId: string | null;
    payloadJson: Prisma.InputJsonValue;
    /** PENDING to run, or SKIPPED with its code. */
    status: 'PENDING' | 'SKIPPED';
    failureReason?: string | null;
    failureDetail?: string | null;
}

export const EXECUTION_PAGE_MAX = 100;

/** The states an execution has finished in. */
export const FINISHED_EXECUTION_STATUSES: readonly AutomationExecutionStatus[] = ['SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED', 'TIMED_OUT'];

export class AutomationExecutionRepository {
    /**
     * Insert-to-claim (inflect's): `null` when the workspace already holds an
     * execution with this idempotency key (another dispatcher, or a re-sent
     * event), which is then silently not run again.
     */
    static async insertOnce(db: PrismaTx, tenantId: string, row: ExecutionInsert, at: Date): Promise<string | null> {
        const { count } = await db.automationExecution.createMany({
            data: [
                {
                    tenantId,
                    ruleId: row.ruleId,
                    ruleVersion: row.ruleVersion,
                    triggerEvent: row.triggerEvent,
                    entityType: row.entityType,
                    entityId: row.entityId,
                    idempotencyKey: row.idempotencyKey,
                    rootExecutionId: row.rootExecutionId,
                    sourceExecutionId: row.sourceExecutionId,
                    depth: row.depth,
                    triggeredBy: row.triggeredBy,
                    triggeredByUserId: row.triggeredByUserId,
                    payloadJson: row.payloadJson,
                    status: row.status,
                    failureReason: row.failureReason ?? null,
                    failureDetail: row.failureDetail ?? null,
                    ...(row.status === 'SKIPPED' ? { finishedAt: at } : {}),
                },
            ],
            skipDuplicates: true,
        });
        if (count === 0) return null;
        const created = await db.automationExecution.findUnique({
            where: { tenantId_idempotencyKey: { tenantId, idempotencyKey: row.idempotencyKey } },
            select: { id: true },
        });
        return created?.id ?? null;
    }

    static async getById(db: PrismaTx, tenantId: string, id: string): Promise<AutomationExecutionRow | null> {
        return db.automationExecution.findFirst({ where: { id, tenantId }, select: EXECUTION_SELECT });
    }

    /** PENDING → RUNNING. `false` when it was cancelled (or claimed) first: the action must not run. */
    static async claim(db: PrismaTx, tenantId: string, id: string, at: Date): Promise<boolean> {
        const { count } = await db.automationExecution.updateMany({ where: { id, tenantId, status: 'PENDING' }, data: { status: 'RUNNING', startedAt: at } });
        return count > 0;
    }

    /** PENDING → SKIPPED with its code (the execution limit refused it after the insert). */
    static async skipPending(db: PrismaTx, tenantId: string, id: string, failureReason: string, at: Date): Promise<boolean> {
        const { count } = await db.automationExecution.updateMany({
            where: { id, tenantId, status: 'PENDING' },
            data: { status: 'SKIPPED', failureReason, finishedAt: at },
        });
        return count > 0;
    }

    /**
     * RUNNING → a finished state. `false` when a person cancelled it, or the
     * watchdog timed it out, mid-flight: the record of either is kept.
     */
    static async settle(
        db: PrismaTx,
        tenantId: string,
        id: string,
        status: 'SUCCEEDED' | 'FAILED' | 'SKIPPED' | 'TIMED_OUT',
        fields: { failureReason?: string | null; failureDetail?: string | null; outcomeJson?: Prisma.InputJsonValue },
        at: Date,
    ): Promise<boolean> {
        const { count } = await db.automationExecution.updateMany({
            where: { id, tenantId, status: 'RUNNING' },
            data: {
                status,
                failureReason: fields.failureReason ?? null,
                failureDetail: fields.failureDetail ?? null,
                ...(fields.outcomeJson !== undefined ? { outcomeJson: fields.outcomeJson } : {}),
                finishedAt: at,
            },
        });
        return count > 0;
    }

    /** A person's cancel (the map's rule 11): PENDING or RUNNING → CANCELLED. */
    static async cancel(db: PrismaTx, tenantId: string, id: string, at: Date): Promise<boolean> {
        const { count } = await db.automationExecution.updateMany({
            where: { id, tenantId, status: { in: ['PENDING', 'RUNNING'] } },
            data: { status: 'CANCELLED', failureReason: 'CANCELLED_BY_PERSON', finishedAt: at },
        });
        return count > 0;
    }

    /**
     * Has this rule already run for this entity under this root (decision 621,
     * the revisit refusal)? The root itself counts.
     */
    static async ranUnderRoot(db: PrismaTx, tenantId: string, ruleId: string, entityId: string, rootExecutionId: string): Promise<boolean> {
        const hit = await db.automationExecution.findFirst({
            where: {
                tenantId,
                ruleId,
                entityId,
                status: { not: 'SKIPPED' },
                OR: [{ rootExecutionId }, { id: rootExecutionId }],
            },
            select: { id: true },
        });
        return hit !== null;
    }

    /** One page of the log, newest first, keyset on `(createdAt, id)`. */
    static async listPage(
        db: PrismaTx,
        tenantId: string,
        filters: { ruleId?: string; status?: AutomationExecutionStatus; rootExecutionId?: string },
        page: { limit: number; before?: { createdAt: Date; id: string } },
    ): Promise<AutomationExecutionRow[]> {
        const before = page.before;
        return db.automationExecution.findMany({
            where: {
                tenantId,
                ...(filters.ruleId ? { ruleId: filters.ruleId } : {}),
                ...(filters.status ? { status: filters.status } : {}),
                AND: [
                    ...(filters.rootExecutionId ? [{ OR: [{ rootExecutionId: filters.rootExecutionId }, { id: filters.rootExecutionId }] }] : []),
                    ...(before ? [{ OR: [{ createdAt: { lt: before.createdAt } }, { createdAt: before.createdAt, id: { lt: before.id } }] }] : []),
                ],
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: Math.min(page.limit, EXECUTION_PAGE_MAX) + 1,
            select: EXECUTION_SELECT,
        });
    }

    /**
     * The Analytics tab's read (5.1b): the window's executions, newest first,
     * at most `take` (the caller reads one past its bound to say it was cut),
     * codes and times only. On `(tenantId, createdAt)`.
     */
    static async inWindow(db: PrismaTx, tenantId: string, since: Date, take: number) {
        return db.automationExecution.findMany({
            where: { tenantId, createdAt: { gte: since } },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take,
            select: { ruleId: true, status: true, failureReason: true, startedAt: true, finishedAt: true, createdAt: true },
        });
    }

    /** RUNNING executions started before `startedBefore`, with their rule's timeout, at most `take` (the watchdog). */
    static async runningSince(db: PrismaTx, tenantId: string, startedBefore: Date, take: number) {
        return db.automationExecution.findMany({
            where: { tenantId, status: 'RUNNING', startedAt: { lt: startedBefore } },
            orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
            take,
            select: { id: true, ruleId: true, startedAt: true, rule: { select: { timeoutMinutes: true } } },
        });
    }

    /** PENDING executions created before `createdBefore` that nobody claimed, at most `take` (the watchdog). */
    static async pendingSince(db: PrismaTx, tenantId: string, createdBefore: Date, take: number) {
        return db.automationExecution.findMany({
            where: { tenantId, status: 'PENDING', createdAt: { lt: createdBefore } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take,
            select: { id: true, ruleId: true },
        });
    }

    /** PENDING → FAILED for one nobody claimed (the watchdog). */
    static async failUnclaimed(db: PrismaTx, tenantId: string, id: string, failureReason: string, at: Date): Promise<boolean> {
        const { count } = await db.automationExecution.updateMany({
            where: { id, tenantId, status: 'PENDING' },
            data: { status: 'FAILED', failureReason, finishedAt: at },
        });
        return count > 0;
    }

    /** Delete one page of executions created before `before` (decision 628); answers how many went. */
    static async purgePage(db: PrismaTx, tenantId: string, before: Date, take: number): Promise<number> {
        const ids = await db.automationExecution.findMany({
            where: { tenantId, createdAt: { lt: before } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take,
            select: { id: true },
        });
        if (ids.length === 0) return 0;
        const { count } = await db.automationExecution.deleteMany({ where: { tenantId, id: { in: ids.map((r) => r.id) } } });
        return count;
    }
}

// ─── Execution limits (decision 622) ─────────────────────────────────

export type LimitVerdict = 'ok' | 'workspace' | 'rule';

export class AutomationUsageRepository {
    /** The workspace's limits, or `null` for the defaults (no row). */
    static async settings(db: PrismaTx, tenantId: string) {
        return db.tenantAutomationSettings.findUnique({
            where: { tenantId },
            select: { workspaceHourlyLimit: true, ruleHourlyLimit: true, version: true, updatedAt: true },
        });
    }

    static async upsertSettings(db: PrismaTx, tenantId: string, limits: { workspaceHourlyLimit: number; ruleHourlyLimit: number }) {
        return db.tenantAutomationSettings.upsert({
            where: { tenantId },
            create: { tenantId, ...limits },
            update: { ...limits, version: { increment: 1 } },
            select: { workspaceHourlyLimit: true, ruleHourlyLimit: true, version: true, updatedAt: true },
        });
    }

    /**
     * Count one execution against the hour's two limits, under each count
     * row's lock (`ON CONFLICT DO UPDATE … WHERE`): the workspace's first,
     * then the rule's; a refused rule returns the workspace's one. Answers
     * which limit refused, or `ok`.
     */
    static async countExecution(db: PrismaTx, tenantId: string, ruleId: string, hourStart: Date, limits: { workspace: number; rule: number }): Promise<LimitVerdict> {
        const workspace = await db.$queryRaw<Array<{ n: number }>>`
            INSERT INTO "TenantAutomationUsage" ("tenantId", "scope", "hourStart", "executionCount")
            VALUES (${tenantId}, 'workspace', ${hourStart}, 1)
            ON CONFLICT ("tenantId", "scope", "hourStart") DO UPDATE
                SET "executionCount" = "TenantAutomationUsage"."executionCount" + 1
                WHERE "TenantAutomationUsage"."executionCount" < ${limits.workspace}
            RETURNING "executionCount" AS n`;
        if (workspace.length === 0) return 'workspace';
        const scope = `rule:${ruleId}`;
        const rule = await db.$queryRaw<Array<{ n: number }>>`
            INSERT INTO "TenantAutomationUsage" ("tenantId", "scope", "hourStart", "executionCount")
            VALUES (${tenantId}, ${scope}, ${hourStart}, 1)
            ON CONFLICT ("tenantId", "scope", "hourStart") DO UPDATE
                SET "executionCount" = "TenantAutomationUsage"."executionCount" + 1
                WHERE "TenantAutomationUsage"."executionCount" < ${limits.rule}
            RETURNING "executionCount" AS n`;
        if (rule.length > 0) return 'ok';
        await db.$executeRaw`
            UPDATE "TenantAutomationUsage" SET "executionCount" = "executionCount" - 1
            WHERE "tenantId" = ${tenantId} AND "scope" = 'workspace' AND "hourStart" = ${hourStart} AND "executionCount" > 0`;
        return 'rule';
    }

    /** Claim the hour's one limit bell for a scope; `true` once an hour (decision 622). */
    static async claimLimitBell(db: PrismaTx, tenantId: string, scope: string, hourStart: Date, at: Date): Promise<boolean> {
        const { count } = await db.tenantAutomationUsage.updateMany({
            where: { tenantId, scope, hourStart, limitBellAt: null },
            data: { limitBellAt: at },
        });
        return count > 0;
    }

    /** Delete the counts of hours before `before` (the purge). */
    static async purgeBefore(db: PrismaTx, tenantId: string, before: Date): Promise<number> {
        const { count } = await db.tenantAutomationUsage.deleteMany({ where: { tenantId, hourStart: { lt: before } } });
        return count;
    }
}

// ─── The items a rule created (decision 626) ─────────────────────────

export class AutomationCreatedWorkItemRepository {
    /**
     * Is there an item this rule created for this source that is still open
     * and live? (decision 626: no second item while it is.) One read, bounded
     * by the records of the pair.
     */
    static async openItemFor(db: PrismaTx, tenantId: string, ruleId: string, sourceEntityId: string): Promise<string | null> {
        const rows = await db.automationCreatedWorkItem.findMany({
            where: {
                tenantId,
                ruleId,
                sourceEntityId,
                workItem: { deletedAt: null, stateCategory: { notIn: ['DONE', 'CANCELLED'] } },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: 1,
            select: { workItemId: true },
        });
        return rows[0]?.workItemId ?? null;
    }

    static async record(db: PrismaTx, tenantId: string, ruleId: string, sourceEntityId: string, workItemId: string): Promise<void> {
        await db.automationCreatedWorkItem.create({ data: { tenantId, ruleId, sourceEntityId, workItemId } });
    }

    /** The per-rule lock a create takes before its check (decision 626), so two executions cannot both create. */
    static async lockPair(db: PrismaTx, tenantId: string, ruleId: string, sourceEntityId: string): Promise<void> {
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`automation-create:${tenantId}:${ruleId}:${sourceEntityId}`}))`;
    }
}

/**
 * The rounds a rule's "Add review step" has added a step to (5.1d, decision
 * 627: at most once per rule and round). The only writer of
 * `AutomationReviewStepAddition`; written in the step's own transaction, under
 * the item's review lock, so two executions of one rule cannot both add.
 */
export class AutomationReviewStepAdditionRepository {
    static async exists(db: PrismaTx, tenantId: string, ruleId: string, roundId: string): Promise<boolean> {
        const row = await db.automationReviewStepAddition.findUnique({ where: { tenantId_ruleId_roundId: { tenantId, ruleId, roundId } }, select: { id: true } });
        return row !== null;
    }

    static async record(db: PrismaTx, tenantId: string, ruleId: string, roundId: string, workItemId: string): Promise<void> {
        await db.automationReviewStepAddition.create({ data: { tenantId, ruleId, roundId, workItemId } });
    }
}
