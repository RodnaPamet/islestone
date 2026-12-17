/**
 * The automation schedules (sub-phase 5.1d; docs/porting/maps/5.1.md, "Jobs"
 * and "Recurring rules"; owner decisions 620, 632 and 633):
 *
 *   - `automation-schedule-sweep` (daily, 00:20 in `NOTIFICATIONS_TZ`): for
 *     every On, not held rule on a date trigger, the open items due, the
 *     milestones due and the cycles starting so many days from today (the
 *     rule's own offset), plus the day before as a catch-up, each fired for
 *     that rule alone with the stable key `<entityId>:<date>`, so a second
 *     sweep or the catch-up never fires one rule for one entity and date
 *     twice.
 *   - `automation-recurring-sweep` (every 15 minutes, just after each quarter
 *     hour): every On, not held recurring rule whose `nextFireAt` has passed
 *     fires once for the latest missed time within 24 hours (older ones are
 *     skipped, the recurrence job's rule) with the stable key
 *     `<ruleId>:<scheduledFor>`, and its `nextFireAt` moves to the next time
 *     by one conditional claim (`claimRecurringFire`), so two sweeps never
 *     fire one time twice.
 *
 * Both are database sweeps, never BullMQ repeatables per rule (the schedule
 * stays in the database under row-level security), and both only enqueue
 * `automation-event-dispatch` with the rule in `targetRuleId`: the dispatcher
 * and the engine do the rest (limits, depth, conditions, the action, as the
 * system user narrowed to its keys, decision 617). Fires are spread over
 * hours (`fireDelayMs`) so one sweep does not spend a rule's or a workspace's
 * hourly limit at once (decision 622): a fire past the limit is recorded
 * `LIMIT_REACHED` and, its key being taken, never made up.
 *
 * Dates are date-only: "today" is today in `NOTIFICATIONS_TZ` (as the cycle
 * rollover and the due reminders read it), and an entity's date is never
 * passed through a zone. A recurring rule's time is read in its calendar's
 * zone (`automation-schedule.ts`).
 *
 * Written for Islestone after inflect-compliance's
 * `src/app-layer/jobs/schedule-trigger-sweep.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1): the per-rule window,
 * the catch-up and the key on the entity's own date kept; the recurring sweep
 * is new (inflect has none).
 */
import { runInTenantContext } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { parseScheduleConfig, type RecurringSchedule } from '@/lib/automation/schedule';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';

import type { AutomationEventDataMap } from '../automation/event-contracts';
import type { AutomationEventName } from '../automation/events';
import { buildTenantSystemJobContext } from '../context-system';
import { dateTriggerStableKey, entityDateWindow, fireDayOf } from '../domain/automation/date-triggers';
import { latestMissedFire, nextRecurringFire } from '../domain/automation/recurring';
import { epochDayToDate, fromEpochDay, toEpochDay, type EpochDay } from '../domain/schedule/calendar';
import { dayKeyInTz } from '../notifications/work-item-due';
import { AutomationRuleRepository, type AutomationRuleRow } from '../repositories/AutomationRuleRepository';
import { CycleRepository } from '../repositories/CycleRepository';
import { MilestoneRepository } from '../repositories/MilestoneRepository';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import { recurringCalendarFor } from '../usecases/automation-schedule';
import { notificationsTz } from '../usecases/work-item-shared';
import { enqueue } from './queue';
import type { AutomationEventDispatchPayload } from './types';

/** Workspaces one sweep reads, read one past (a truncation is logged). */
export const SCHEDULE_SWEEP_WORKSPACES = 2_000;
/** Date-trigger rules one workspace's sweep reads, read one past (a truncation is logged). */
export const DATE_RULES_PER_WORKSPACE = 500;
/** Entities one date rule fires for in one sweep, read one past (a truncation is logged; the map's rule 5). */
export const DATE_FIRES_PER_RULE = 2_000;
/** Recurring rules one workspace's sweep fires (at most 50 are On, decision 632). */
export const RECURRING_RULES_PER_SWEEP = 100;
/** Fires one rule's dispatches take an hour: below its default hourly limit (500, decision 622). */
export const FIRES_PER_RULE_HOUR = 400;
/** Fires one workspace's dispatches take an hour: below its default hourly limit (5,000). */
export const FIRES_PER_WORKSPACE_HOUR = 4_000;
const HOUR_MS = 3_600_000;
/** The workspace's item page in the date sweep's keyset walk. */
const ITEM_PAGE = 500;

type DateTrigger = 'WORK_ITEM_DUE' | 'CYCLE_STARTED' | 'MILESTONE_DUE';
type DueItem = Awaited<ReturnType<typeof WorkItemRepository.dueForAutomation>>[number];

/**
 * How long a fire waits so the sweep's dispatches stay within the limits:
 * the rule's `ruleIndex`-th fire and the workspace's `workspaceIndex`-th each
 * wait whole hours past their hourly share.
 */
export function fireDelayMs(ruleIndex: number, workspaceIndex: number): number {
    return Math.max(Math.floor(ruleIndex / FIRES_PER_RULE_HOUR), Math.floor(workspaceIndex / FIRES_PER_WORKSPACE_HOUR)) * HOUR_MS;
}

/**
 * Emit one date-trigger or recurring event for ONE rule (5.1d): never on the
 * bus, which would broadcast it to every rule on the event; the dispatch
 * names the rule (`targetRuleId`) and the cause. Never throws: a fire that
 * could not be enqueued is logged, and (for a recurring rule) not claimed, so
 * the next sweep makes it again.
 */
export async function emitScheduledRuleEvent<E extends AutomationEventName>(
    rule: Pick<AutomationRuleRow, 'id' | 'tenantId'>,
    input: { event: E; entityType: string; entityId: string; stableKey: string; emittedAt: Date; data: AutomationEventDataMap[E] },
    cause: 'SCHEDULE' | 'RECURRING',
    delayMs = 0,
): Promise<boolean> {
    const payload: AutomationEventDispatchPayload = {
        tenantId: rule.tenantId,
        targetRuleId: rule.id,
        triggeredBy: cause,
        event: {
            event: input.event,
            tenantId: rule.tenantId,
            entityType: input.entityType,
            entityId: input.entityId,
            actorUserId: null,
            actorType: 'JOB',
            emittedAt: input.emittedAt.toISOString(),
            stableKey: input.stableKey,
            data: input.data as unknown as Record<string, unknown>,
        },
    };
    try {
        await enqueue('automation-event-dispatch', payload, delayMs > 0 ? { delay: delayMs } : undefined);
        return true;
    } catch (err) {
        logger.error('automation scheduled fire not enqueued', { component: 'automation', event: input.event, error: err instanceof Error ? err.name : 'unknown' });
        return false;
    }
}

async function workspaces(kind: 'date' | 'recurring', now: Date, tenantId: string | undefined): Promise<string[]> {
    if (tenantId) return [tenantId];
    const ids = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) =>
        kind === 'date'
            ? AutomationRuleRepository.workspacesWithDateRules(db, SCHEDULE_SWEEP_WORKSPACES + 1)
            : AutomationRuleRepository.workspacesWithDueRecurring(db, now, SCHEDULE_SWEEP_WORKSPACES + 1),
    );
    if (ids.length > SCHEDULE_SWEEP_WORKSPACES) logger.warn('automation schedule sweep truncated', { component: 'automation', kind, read: SCHEDULE_SWEEP_WORKSPACES });
    return ids.slice(0, SCHEDULE_SWEEP_WORKSPACES);
}

function offsetOf(rule: AutomationRuleRow): number | null {
    const s = parseScheduleConfig(rule.scheduleConfigJson);
    return s?.kind === 'DATE' ? s.offsetDays : null;
}

function day(d: Date): string {
    return fromEpochDay(toEpochDay(d));
}

export interface ScheduleSweepResult {
    tenants: number;
    rules: number;
    fired: number;
    truncated: number;
}

/** The daily date sweep (decision 620). */
export async function processAutomationScheduleSweep(options: { tenantId?: string; now?: Date } = {}): Promise<ScheduleSweepResult> {
    return runJob('automation-schedule-sweep', async () => {
        const now = options.now ?? new Date();
        const today: EpochDay = toEpochDay(dayKeyInTz(now, notificationsTz()));
        const result: ScheduleSweepResult = { tenants: 0, rules: 0, fired: 0, truncated: 0 };
        for (const tenantId of await workspaces('date', now, options.tenantId)) {
            // guardrail-allow: n+1 — one workspace at a time, at most SCHEDULE_SWEEP_WORKSPACES.
            const r = await sweepDateRules(tenantId, today, now);
            result.tenants += 1;
            result.rules += r.rules;
            result.fired += r.fired;
            result.truncated += r.truncated;
        }
        if (result.fired > 0 || result.truncated > 0) logger.info('automation date sweep finished', { component: 'automation', ...result });
        return result;
    });
}

async function sweepDateRules(tenantId: string, today: EpochDay, now: Date): Promise<{ rules: number; fired: number; truncated: number }> {
    const ctx = await buildTenantSystemJobContext({ tenantId, job: 'automation-schedule-sweep' });
    const read = await runInTenantContext(ctx, (db) => AutomationRuleRepository.dateTriggerRules(db, tenantId, DATE_RULES_PER_WORKSPACE + 1));
    let truncated = 0;
    if (read.length > DATE_RULES_PER_WORKSPACE) {
        truncated++;
        logger.warn('automation date sweep read more rules than it fires', { component: 'automation', read: DATE_RULES_PER_WORKSPACE });
    }
    const rules = read.slice(0, DATE_RULES_PER_WORKSPACE);
    let fired = 0;
    for (const rule of rules) {
        const offset = offsetOf(rule);
        if (offset === null) continue;
        const w = entityDateWindow(today, offset);
        const window = { from: epochDayToDate(w.from), to: epochDayToDate(w.to) };
        // guardrail-allow: n+1 — one rule at a time, at most DATE_RULES_PER_WORKSPACE, each its own bounded read.
        const out = await fireDateRule(ctx, rule, rule.triggerEvent as DateTrigger, offset, window, now, fired);
        fired += out.fired;
        if (out.truncated) {
            truncated++;
            logger.warn('automation date rule matched more than it fires in one sweep', { component: 'automation', ruleId: rule.id, read: DATE_FIRES_PER_RULE });
        }
    }
    return { rules: rules.length, fired, truncated };
}

async function fireDateRule(
    ctx: Awaited<ReturnType<typeof buildTenantSystemJobContext>>,
    rule: AutomationRuleRow,
    trigger: DateTrigger,
    offsetDays: number,
    window: { from: Date; to: Date },
    now: Date,
    firedBefore: number,
): Promise<{ fired: number; truncated: boolean }> {
    const tenantId = rule.tenantId;
    const dateData = (date: Date) => ({ date: day(date), offsetDays, fireDay: fromEpochDay(fireDayOf(toEpochDay(date), offsetDays)) });
    let fired = 0;
    const delay = () => fireDelayMs(fired, firedBefore + fired);
    if (trigger === 'WORK_ITEM_DUE') {
        let after: { dueDate: Date; id: string } | null = null;
        let seen = 0;
        while (seen <= DATE_FIRES_PER_RULE) {
            const cursor: { dueDate: Date; id: string } | null = after;
            // guardrail-allow: n+1 — a bounded keyset walk, pages of ITEM_PAGE up to DATE_FIRES_PER_RULE + 1.
            const page: DueItem[] = await runInTenantContext(ctx, (db) => WorkItemRepository.dueForAutomation(db, tenantId, window, rule.projectId, cursor, ITEM_PAGE));
            for (const item of page) {
                if (seen++ >= DATE_FIRES_PER_RULE) return { fired, truncated: true };
                if (!item.dueDate) continue;
                const ok = await emitScheduledRuleEvent(
                    rule,
                    {
                        event: 'WORK_ITEM_DUE',
                        entityType: 'WorkItem',
                        entityId: item.id,
                        stableKey: dateTriggerStableKey(item.id, item.dueDate),
                        emittedAt: now,
                        data: { projectId: item.projectId, teamId: item.teamId, version: item.version, ...dateData(item.dueDate) },
                    },
                    'SCHEDULE',
                    delay(),
                );
                if (ok) fired++;
            }
            if (page.length < ITEM_PAGE) break;
            const last: DueItem = page[page.length - 1]!;
            after = { dueDate: last.dueDate!, id: last.id };
        }
        return { fired, truncated: false };
    }
    if (trigger === 'MILESTONE_DUE') {
        const rows = await runInTenantContext(ctx, (db) => MilestoneRepository.dueForAutomation(db, tenantId, window, rule.projectId, DATE_FIRES_PER_RULE + 1));
        for (const m of rows.slice(0, DATE_FIRES_PER_RULE)) {
            if (!m.dueDate) continue;
            const ok = await emitScheduledRuleEvent(
                rule,
                { event: 'MILESTONE_DUE', entityType: 'Milestone', entityId: m.id, stableKey: dateTriggerStableKey(m.id, m.dueDate), emittedAt: now, data: { projectId: m.projectId, ...dateData(m.dueDate) } },
                'SCHEDULE',
                delay(),
            );
            if (ok) fired++;
        }
        return { fired, truncated: rows.length > DATE_FIRES_PER_RULE };
    }
    // A cycle is its team's: only a workspace rule hears its start (the save refuses a project's).
    if (rule.projectId) return { fired: 0, truncated: false };
    const rows = await runInTenantContext(ctx, (db) => CycleRepository.startingForAutomation(db, tenantId, window, DATE_FIRES_PER_RULE + 1));
    for (const c of rows.slice(0, DATE_FIRES_PER_RULE)) {
        const ok = await emitScheduledRuleEvent(
            rule,
            { event: 'CYCLE_STARTED', entityType: 'Cycle', entityId: c.id, stableKey: dateTriggerStableKey(c.id, c.startsOn), emittedAt: now, data: { projectId: null, teamId: c.teamId, ...dateData(c.startsOn) } },
            'SCHEDULE',
            delay(),
        );
        if (ok) fired++;
    }
    return { fired, truncated: rows.length > DATE_FIRES_PER_RULE };
}

export interface RecurringSweepResult {
    tenants: number;
    fired: number;
    skipped: number;
}

/** The recurring sweep (decision 620): every due recurring rule fires once and moves to its next time. */
export async function processAutomationRecurringSweep(options: { tenantId?: string; now?: Date } = {}): Promise<RecurringSweepResult> {
    return runJob('automation-recurring-sweep', async () => {
        const now = options.now ?? new Date();
        const result: RecurringSweepResult = { tenants: 0, fired: 0, skipped: 0 };
        for (const tenantId of await workspaces('recurring', now, options.tenantId)) {
            // guardrail-allow: n+1 — one workspace at a time, at most SCHEDULE_SWEEP_WORKSPACES.
            const r = await sweepRecurring(tenantId, now);
            result.tenants += 1;
            result.fired += r.fired;
            result.skipped += r.skipped;
        }
        if (result.fired + result.skipped > 0) logger.info('automation recurring sweep finished', { component: 'automation', ...result });
        return result;
    });
}

async function sweepRecurring(tenantId: string, now: Date): Promise<{ fired: number; skipped: number }> {
    const ctx = await buildTenantSystemJobContext({ tenantId, job: 'automation-recurring-sweep' });
    const due = await runInTenantContext(ctx, (db) => AutomationRuleRepository.dueRecurring(db, tenantId, now, RECURRING_RULES_PER_SWEEP));
    let fired = 0;
    let skipped = 0;
    for (const [index, rule] of due.entries()) {
        const schedule = parseScheduleConfig(rule.scheduleConfigJson);
        const read = rule.nextFireAt;
        if (!read) continue;
        // guardrail-allow: n+1 — one rule at a time, at most RECURRING_RULES_PER_SWEEP (50 are On at most).
        const on = await runInTenantContext(ctx, (db) => recurringCalendarFor(db, ctx, rule.projectId));
        const recurring = schedule?.kind === 'RECURRING' ? (schedule as RecurringSchedule) : null;
        const fire = recurring ? latestMissedFire(recurring, on, read, now) : null;
        const next = recurring ? nextRecurringFire(recurring, on, now) : null;
        if (fire) {
            const scheduledFor = fire.toISOString();
            const ok = await emitScheduledRuleEvent(
                rule,
                {
                    event: 'RULE_SCHEDULE_FIRED',
                    entityType: 'AutomationRule',
                    entityId: rule.id,
                    stableKey: `${rule.id}:${scheduledFor}`,
                    emittedAt: fire,
                    data: { projectId: rule.projectId, scheduledFor },
                },
                'RECURRING',
                fireDelayMs(0, index),
            );
            // Not enqueued: leave the time unclaimed, so the next sweep tries it again.
            if (!ok) continue;
        }
        // guardrail-allow: n+1 — one conditional claim per due rule, at most RECURRING_RULES_PER_SWEEP.
        const claimed = await runInTenantContext(ctx, (db) => AutomationRuleRepository.claimRecurringFire(db, tenantId, rule.id, read, next));
        if (claimed && fire) fired++;
        else if (claimed) skipped++;
    }
    return { fired, skipped };
}
