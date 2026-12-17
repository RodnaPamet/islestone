/**
 * A rule's schedule (sub-phase 5.1d; docs/porting/maps/5.1.md, "Recurring
 * rules"; owner decisions 620, 632 and 633): the one Zod schema the builder
 * writes and the save reads, for the two kinds of rule a schedule drives.
 *
 *   - **A date trigger** (`DATE`): a rule on `WORK_ITEM_DUE`, `CYCLE_STARTED`
 *     or `MILESTONE_DUE` fires so many days before (negative) or after
 *     (positive) the entity's own date, once per entity and date, from the
 *     daily date sweep. Date-only: never a time.
 *   - **A recurring rule** (`RECURRING`, the trigger `RULE_SCHEDULE_FIRED`):
 *     not a cron string, a structured schedule (decision 620): every day,
 *     every working day of the rule's calendar, some weekdays, or one day a
 *     month (1 to 28, or the last), at a time on a quarter hour. At most once
 *     a day (decision 632); it carries no item (decision 633).
 *
 * Client-safe (zod and the import-free catalogue only): the builder validates
 * with it.
 * Written fresh for Islestone (inflect-compliance has no recurring trigger;
 * its `DATE_RELATIVE` schedule is the date trigger's pattern).
 */
import { z } from 'zod';
import { RULE_SCOPED_AUTOMATION_EVENTS } from '@/app-layer/automation/events';

/** The date triggers, each fired by the daily date sweep (decision 620). */
export const DATE_TRIGGERS = ['WORK_ITEM_DUE', 'CYCLE_STARTED', 'MILESTONE_DUE'] as const;
export type DateTriggerName = (typeof DATE_TRIGGERS)[number];

/** The recurring rule's trigger: a fire of the rule's own schedule. */
export const RECURRING_TRIGGER = 'RULE_SCHEDULE_FIRED' as const;

/** Every trigger a schedule drives: the catalogue's rule-scoped events. */
export const SCHEDULE_TRIGGERS = RULE_SCOPED_AUTOMATION_EVENTS;
export type ScheduleTriggerName = (typeof SCHEDULE_TRIGGERS)[number];

/** At most this many recurring rules On in a workspace (decision 632). */
export const RECURRING_RULES_MAX = 50;

/** A date trigger reaches at most a year either side of the entity's date. */
export const DATE_OFFSET_MAX_DAYS = 365;

export const RECURRING_FREQUENCIES = ['DAILY', 'WORKING_DAYS', 'WEEKLY', 'MONTHLY'] as const;
export type RecurringFrequency = (typeof RECURRING_FREQUENCIES)[number];

/** `HH:MM` on a quarter hour, 00:00 to 23:45 (decision 632). */
export const QUARTER_HOUR = /^([01]\d|2[0-3]):(00|15|30|45)$/;

export const DateScheduleSchema = z
    .object({
        kind: z.literal('DATE'),
        /** Days after the entity's date (negative: before); 0 is the date itself. */
        offsetDays: z.number().int().min(-DATE_OFFSET_MAX_DAYS).max(DATE_OFFSET_MAX_DAYS),
    })
    .strict();

export const RecurringScheduleSchema = z
    .object({
        kind: z.literal('RECURRING'),
        frequency: z.enum(RECURRING_FREQUENCIES),
        time: z.string().regex(QUARTER_HOUR, 'A time is HH:MM on a quarter hour.'),
        /** ISO weekdays (1 Monday … 7 Sunday), for `WEEKLY` only. */
        weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
        /** 1 to 28, or the month's last day, for `MONTHLY` only. */
        dayOfMonth: z.union([z.number().int().min(1).max(28), z.literal('LAST')]).optional(),
    })
    .strict()
    .refine((s) => (s.frequency === 'WEEKLY') === (s.weekdays !== undefined), { message: 'Weekdays are named for a weekly schedule, and only for one.', path: ['weekdays'] })
    .refine((s) => (s.frequency === 'MONTHLY') === (s.dayOfMonth !== undefined), { message: 'A day of the month is named for a monthly schedule, and only for one.', path: ['dayOfMonth'] })
    .refine((s) => s.weekdays === undefined || new Set(s.weekdays).size === s.weekdays.length, { message: 'A weekday is named once.', path: ['weekdays'] });

export const ScheduleConfigSchema = z.union([DateScheduleSchema, RecurringScheduleSchema]);

export type DateSchedule = z.infer<typeof DateScheduleSchema>;
export type RecurringSchedule = z.infer<typeof RecurringScheduleSchema>;
export type ScheduleConfig = DateSchedule | RecurringSchedule;

export function isScheduleTrigger(event: string): event is ScheduleTriggerName {
    return (SCHEDULE_TRIGGERS as readonly string[]).includes(event);
}

export function isDateTrigger(event: string): event is DateTriggerName {
    return (DATE_TRIGGERS as readonly string[]).includes(event);
}

/** The schedule kind a trigger takes, or `null` for an event trigger (which takes none). */
export function scheduleKindFor(event: string): ScheduleConfig['kind'] | null {
    if (event === RECURRING_TRIGGER) return 'RECURRING';
    return isDateTrigger(event) ? 'DATE' : null;
}

/** Parse a stored or sent schedule; `null` when it does not parse. */
export function parseScheduleConfig(raw: unknown): ScheduleConfig | null {
    const r = ScheduleConfigSchema.safeParse(raw);
    return r.success ? r.data : null;
}

/** A recurring schedule's time as minutes after midnight. */
export function minuteOfDay(time: string): number {
    const [h, m] = time.split(':').map(Number) as [number, number];
    return h * 60 + m;
}
