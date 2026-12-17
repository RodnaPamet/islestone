/**
 * Automation rules (sub-phase 5.1a; docs/porting/maps/5.1.md, "The model").
 *
 * Every read and write names the workspace. `actionConfigJson` is encrypted
 * by the field-encryption extension (the manifest), so callers hand it and
 * read it as JSON text. A rule is archived, never deleted (`app_user` holds
 * no DELETE): archive is the delete.
 *
 * Copied from inflect-compliance `src/app-layer/automation/AutomationRuleRepository.ts`
 * at 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1): the cross-tenant
 * chain-target check kept (now `chainTargets`, read under the workspace's
 * lock); the reads bounded; the scope, the hold, the failure count and the
 * actor stamps added.
 */
import type { AutomationActionType, AutomationRuleHold, AutomationRuleStatus, Prisma } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
import { recordNotice } from '@/lib/live/collector';
import type { ChangeNotice } from '@/lib/live/notice-schema';

/** At most this many rules are listed in one read (the rules page pages them in 5.1b). */
export const AUTOMATION_RULE_LIST_MAX = 500;

/** The columns every engine read takes. */
const RULE_SELECT = {
    id: true,
    tenantId: true,
    projectId: true,
    name: true,
    description: true,
    status: true,
    heldAt: true,
    holdReason: true,
    triggerEvent: true,
    triggerFilterJson: true,
    conditionJson: true,
    scheduleConfigJson: true,
    nextFireAt: true,
    actionType: true,
    actionConfigJson: true,
    nextRuleId: true,
    elseRuleId: true,
    nextRuleDelayMinutes: true,
    timeoutMinutes: true,
    priority: true,
    consecutiveFailures: true,
    version: true,
    lastExecutedAt: true,
    createdByUserId: true,
    updatedByUserId: true,
    createdAt: true,
    updatedAt: true,
    deletedAt: true,
} satisfies Prisma.AutomationRuleSelect;

export type AutomationRuleRow = Prisma.AutomationRuleGetPayload<{ select: typeof RULE_SELECT }>;

export interface AutomationRuleWrite {
    name: string;
    description: string | null;
    projectId?: string | null;
    status: AutomationRuleStatus;
    triggerEvent: string;
    triggerFilterJson: Prisma.InputJsonValue | typeof Prisma.DbNull;
    conditionJson: Prisma.InputJsonValue | typeof Prisma.DbNull;
    /** 5.1d: a date trigger's offset or a recurring schedule; DbNull for an event trigger. */
    scheduleConfigJson: Prisma.InputJsonValue | typeof Prisma.DbNull;
    /** 5.1d: an On recurring rule's next fire, else null (CHECK). */
    nextFireAt: Date | null;
    actionType: AutomationActionType;
    /** JSON text; encrypted by the extension. */
    actionConfigJson: string;
    nextRuleId: string | null;
    elseRuleId: string | null;
    nextRuleDelayMinutes: number;
    timeoutMinutes: number | null;
    priority: number;
}

export interface AutomationRuleListFilters {
    status?: AutomationRuleStatus;
    projectId?: string;
    triggerEvent?: string;
    held?: boolean;
}

/** The content-free `automationRule` change notice (5.1b): the Automations page's reads hear it. */
function ruleNotice(row: { id: string; projectId: string | null }): ChangeNotice {
    return row.projectId ? { kind: 'automationRule', id: row.id, projectId: row.projectId } : { kind: 'automationRule', id: row.id };
}

export class AutomationRuleRepository {
    /**
     * The workspace's rule lock (`automation-rules:<tenantId>`): taken first by
     * every save that can change a chain, so two saves cannot each close half
     * of a cycle (the map's "The model").
     */
    static async lockWorkspaceRules(db: PrismaTx, tenantId: string): Promise<void> {
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`automation-rules:${tenantId}`}))`;
    }

    static async create(db: PrismaTx, tenantId: string, actorUserId: string, data: AutomationRuleWrite): Promise<AutomationRuleRow> {
        const row = await db.automationRule.create({
            data: {
                tenantId,
                projectId: data.projectId ?? null,
                name: data.name,
                description: data.description,
                status: data.status,
                triggerEvent: data.triggerEvent,
                triggerFilterJson: data.triggerFilterJson,
                conditionJson: data.conditionJson,
                scheduleConfigJson: data.scheduleConfigJson,
                nextFireAt: data.nextFireAt,
                actionType: data.actionType,
                actionConfigJson: data.actionConfigJson,
                nextRuleId: data.nextRuleId,
                elseRuleId: data.elseRuleId,
                nextRuleDelayMinutes: data.nextRuleDelayMinutes,
                timeoutMinutes: data.timeoutMinutes,
                priority: data.priority,
                createdByUserId: actorUserId,
                updatedByUserId: actorUserId,
            },
            select: RULE_SELECT,
        });
        recordNotice(db, tenantId, ruleNotice(row));
        return row;
    }

    static async getById(db: PrismaTx, tenantId: string, id: string): Promise<AutomationRuleRow | null> {
        return db.automationRule.findFirst({ where: { id, tenantId }, select: RULE_SELECT });
    }

    /** The rule's row, locked for a save. */
    static async lockForWrite(db: PrismaTx, tenantId: string, id: string): Promise<void> {
        await db.$queryRaw`SELECT 1 FROM "AutomationRule" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
    }

    static async list(db: PrismaTx, tenantId: string, filters: AutomationRuleListFilters = {}): Promise<AutomationRuleRow[]> {
        return db.automationRule.findMany({
            where: {
                tenantId,
                ...(filters.status ? { status: filters.status } : { deletedAt: null }),
                ...(filters.projectId ? { projectId: filters.projectId } : {}),
                ...(filters.triggerEvent ? { triggerEvent: filters.triggerEvent } : {}),
                ...(filters.held === undefined ? {} : filters.held ? { heldAt: { not: null } } : { heldAt: null }),
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: AUTOMATION_RULE_LIST_MAX,
            select: RULE_SELECT,
        });
    }

    /**
     * The rules an event may run: On, not held, not archived, of the event's
     * trigger, and a workspace rule or a rule of the event's project (decision
     * 616). One statement on `(tenantId, triggerEvent, status)`; at most
     * `take` rows (the dispatcher reads one past its bound).
     */
    static async listForEvent(db: PrismaTx, tenantId: string, triggerEvent: string, projectId: string | null, take: number, onlyRuleId?: string): Promise<AutomationRuleRow[]> {
        return db.automationRule.findMany({
            where: {
                tenantId,
                triggerEvent,
                status: 'ENABLED',
                heldAt: null,
                deletedAt: null,
                OR: [{ projectId: null }, ...(projectId ? [{ projectId }] : [])],
                ...(onlyRuleId ? { id: onlyRuleId } : {}),
            },
            orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
            take,
            select: RULE_SELECT,
        });
    }

    /** The rules named by ids (a chain's targets), live or archived, of this workspace only. */
    static async byIds(db: PrismaTx, tenantId: string, ids: readonly string[]): Promise<AutomationRuleRow[]> {
        if (ids.length === 0) return [];
        return db.automationRule.findMany({ where: { tenantId, id: { in: [...ids] } }, take: ids.length, select: RULE_SELECT });
    }

    /**
     * Every live rule's chain edges, for the cycle check (bounded: a workspace
     * holds at most `AUTOMATION_RULE_LIST_MAX` live rules in a chain read).
     */
    static async chainEdges(db: PrismaTx, tenantId: string): Promise<Array<{ id: string; nextRuleId: string | null; elseRuleId: string | null }>> {
        return db.automationRule.findMany({
            where: { tenantId, deletedAt: null, OR: [{ nextRuleId: { not: null } }, { elseRuleId: { not: null } }] },
            take: AUTOMATION_RULE_LIST_MAX * 4,
            select: { id: true, nextRuleId: true, elseRuleId: true },
        });
    }

    /** A versioned change: `null` when the version moved on (409 for the caller). */
    static async updateVersioned(
        db: PrismaTx,
        tenantId: string,
        id: string,
        version: number,
        actorUserId: string,
        data: Partial<AutomationRuleWrite> & { heldAt?: Date | null; holdReason?: AutomationRuleHold | null; consecutiveFailures?: number; deletedAt?: Date | null; nextFireAt?: Date | null },
    ): Promise<AutomationRuleRow | null> {
        const { count } = await db.automationRule.updateMany({
            where: { id, tenantId, version },
            data: { ...data, updatedByUserId: actorUserId, version: { increment: 1 } },
        });
        if (count === 0) return null;
        const row = await AutomationRuleRepository.getById(db, tenantId, id);
        if (row) recordNotice(db, tenantId, ruleNotice(row));
        return row;
    }

    /**
     * After an execution settles (decision 623): a success resets the failure
     * count, a failure adds one. Answers the count after the write. The engine's
     * own bookkeeping: no version bump and no actor stamp.
     */
    static async recordOutcome(db: PrismaTx, tenantId: string, id: string, failed: boolean, at: Date): Promise<number> {
        const rows = failed
            ? await db.$queryRaw<Array<{ n: number }>>`
                UPDATE "AutomationRule" SET "consecutiveFailures" = "consecutiveFailures" + 1, "lastExecutedAt" = ${at}
                WHERE "id" = ${id} AND "tenantId" = ${tenantId} RETURNING "consecutiveFailures" AS n`
            : await db.$queryRaw<Array<{ n: number }>>`
                UPDATE "AutomationRule" SET "consecutiveFailures" = 0, "lastExecutedAt" = ${at}
                WHERE "id" = ${id} AND "tenantId" = ${tenantId} RETURNING "consecutiveFailures" AS n`;
        return rows[0]?.n ?? 0;
    }

    /**
     * Hold a rule (decision 623): once, while it is On and not held. Answers
     * whether this call held it, so only one bell goes out.
     */
    static async hold(db: PrismaTx, tenantId: string, id: string, reason: AutomationRuleHold, at: Date): Promise<boolean> {
        const { count } = await db.automationRule.updateMany({
            where: { id, tenantId, status: 'ENABLED', heldAt: null, deletedAt: null },
            data: { heldAt: at, holdReason: reason, version: { increment: 1 } },
        });
        if (count === 0) return false;
        const row = await db.automationRule.findFirst({ where: { id, tenantId }, select: { id: true, projectId: true } });
        if (row) recordNotice(db, tenantId, ruleNotice(row));
        return true;
    }

    /**
     * Recurring rules On in the workspace (5.1d, decision 632: at most 50),
     * read under the workspace's rule lock by a save that turns one On.
     */
    static async countRecurringOn(db: PrismaTx, tenantId: string, exceptId: string | null): Promise<number> {
        return db.automationRule.count({
            where: { tenantId, triggerEvent: 'RULE_SCHEDULE_FIRED', status: 'ENABLED', deletedAt: null, ...(exceptId ? { id: { not: exceptId } } : {}) },
        });
    }

    /**
     * The workspaces with a recurring rule due (5.1d), across workspaces for
     * the recurring sweep, read under `runWithoutRls({ reason:
     * 'cross-tenant-sweep' })` on `AutomationRule_nextFireAt_idx`: ids only.
     */
    static async workspacesWithDueRecurring(db: PrismaTx, now: Date, take: number): Promise<string[]> {
        const rows = await db.automationRule.findMany({
            where: { nextFireAt: { lte: now }, status: 'ENABLED', heldAt: null, deletedAt: null, tenant: { deletedAt: null } },
            distinct: ['tenantId'],
            orderBy: [{ tenantId: 'asc' }],
            take,
            select: { tenantId: true },
        });
        return rows.map((r) => r.tenantId);
    }

    /** One workspace's recurring rules due now (5.1d), soonest first, at most `take`. */
    static async dueRecurring(db: PrismaTx, tenantId: string, now: Date, take: number): Promise<AutomationRuleRow[]> {
        return db.automationRule.findMany({
            where: { tenantId, triggerEvent: 'RULE_SCHEDULE_FIRED', nextFireAt: { lte: now }, status: 'ENABLED', heldAt: null, deletedAt: null },
            orderBy: [{ nextFireAt: 'asc' }, { id: 'asc' }],
            take,
            select: RULE_SELECT,
        });
    }

    /**
     * The recurring sweep's claim (5.1d): move a rule's `nextFireAt` from the
     * time it read to the next one, only while it still holds the time read
     * and the rule is On and not held. Answers whether this call claimed it,
     * so two sweeps never fire one time twice. The engine's bookkeeping: no
     * version bump, no actor stamp and no change notice (nothing a person sees
     * changed but the next time, which the page reads with the rule).
     */
    static async claimRecurringFire(db: PrismaTx, tenantId: string, id: string, read: Date, next: Date | null): Promise<boolean> {
        const { count } = await db.automationRule.updateMany({
            where: { id, tenantId, nextFireAt: read, status: 'ENABLED', heldAt: null, deletedAt: null },
            data: { nextFireAt: next },
        });
        return count === 1;
    }

    /**
     * Date-trigger rules On in a workspace (5.1d), for the daily date sweep:
     * the three date triggers on `(tenantId, triggerEvent, status)`, at most
     * `take` (the sweep reads one past its bound and logs a truncation).
     */
    static async dateTriggerRules(db: PrismaTx, tenantId: string, take: number): Promise<AutomationRuleRow[]> {
        return db.automationRule.findMany({
            where: { tenantId, triggerEvent: { in: ['WORK_ITEM_DUE', 'CYCLE_STARTED', 'MILESTONE_DUE'] }, status: 'ENABLED', heldAt: null, deletedAt: null },
            orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
            take,
            select: RULE_SELECT,
        });
    }

    /** The workspaces with a date-trigger rule On (5.1d), across workspaces for the daily date sweep: ids only. */
    static async workspacesWithDateRules(db: PrismaTx, take: number): Promise<string[]> {
        const rows = await db.automationRule.findMany({
            where: { triggerEvent: { in: ['WORK_ITEM_DUE', 'CYCLE_STARTED', 'MILESTONE_DUE'] }, status: 'ENABLED', heldAt: null, deletedAt: null, tenant: { deletedAt: null } },
            distinct: ['tenantId'],
            orderBy: [{ tenantId: 'asc' }],
            take,
            select: { tenantId: true },
        });
        return rows.map((r) => r.tenantId);
    }

    /** The Analytics tab's rule counts (5.1b): live rules, those On, and those on hold. */
    static async counts(db: PrismaTx, tenantId: string): Promise<{ total: number; enabled: number; held: number }> {
        const [total, enabled, held] = await Promise.all([
            db.automationRule.count({ where: { tenantId, deletedAt: null } }),
            db.automationRule.count({ where: { tenantId, deletedAt: null, status: 'ENABLED', heldAt: null } }),
            db.automationRule.count({ where: { tenantId, deletedAt: null, heldAt: { not: null } } }),
        ]);
        return { total, enabled, held };
    }

    /** Rules' names by id (the Analytics tab and an item's Activity, 5.1b), archived ones included. */
    static async namesByIds(db: PrismaTx, tenantId: string, ids: readonly string[]): Promise<Array<{ id: string; name: string }>> {
        if (ids.length === 0) return [];
        return db.automationRule.findMany({ where: { tenantId, id: { in: [...ids] } }, take: ids.length, select: { id: true, name: true } });
    }

    /** The live rules a person created (decision 631), at most `take`. */
    static async liveCreatedBy(db: PrismaTx, tenantId: string, userId: string, take: number): Promise<Array<{ id: string; name: string }>> {
        return db.automationRule.findMany({
            where: { tenantId, createdByUserId: userId, deletedAt: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take,
            select: { id: true, name: true },
        });
    }
}
