/**
 * When a recurring rule fires (sub-phase 5.1d; docs/porting/maps/5.1.md,
 * "Recurring rules"; owner decisions 620 and 632). Pure and property-tested:
 * no database, no clock, no environment.
 *
 * A schedule names a local time on a quarter hour and which days; the days
 * are read on the rule's own working calendar (`WORKING_DAYS` skips its
 * non-working weekdays and holidays, through the scheduling module's
 * `isWorkingDay`), and the time in the calendar's zone:
 *
 *   - **A daylight-saving gap** (a local time that does not exist, 02:30 on
 *     the spring night in most of Europe) moves the fire to the next valid
 *     quarter hour that day.
 *   - **An overlap** (a local time that happens twice, on the autumn night)
 *     fires once, at the first of the two instants.
 *   - **At most once a day** (decision 632): each local day is one fire at
 *     most, so a fire is always on a later day than the one before.
 *
 * `nextRecurringFire` is the only reader of a schedule's days and time: the
 * save computes `AutomationRule.nextFireAt` with it and the recurring sweep
 * the time after a fire. `latestMissedFire` is the sweep's catch-up: a worker
 * that was down fires only the latest missed time, and only within 24 hours
 * (the recurrence job's rule).
 *
 * Written fresh for Islestone.
 */
import { fromEpochDay, isoWeekday, isWorkingDay, type CompiledCalendar, type EpochDay } from '../schedule/calendar';
import { minuteOfDay, type RecurringSchedule } from '@/lib/automation/schedule';

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
/** A schedule that matches no day within this many days fires never (a guard, not a rule: every frequency matches within 31). */
const SEARCH_DAYS = 400;
/** The catch-up window (the recurrence job's rule): only a fire this recent is made up. */
export const RECURRING_CATCH_UP_MS = 24 * 60 * MS_PER_MINUTE;

export interface RecurringCalendar {
    /** The IANA zone the schedule's time is read in. */
    timeZone: string;
    /** The calendar `WORKING_DAYS` counts on. */
    calendar: CompiledCalendar;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
    let f = formatters.get(timeZone);
    if (!f) {
        f = new Intl.DateTimeFormat('en-US', {
            timeZone,
            hourCycle: 'h23',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
        });
        formatters.set(timeZone, f);
    }
    return f;
}

/** The wall clock an instant reads in `timeZone`, as milliseconds of a UTC clock showing the same digits. */
export function wallClockMs(timeZone: string, instant: number): number {
    const parts = formatterFor(timeZone).formatToParts(new Date(instant));
    const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const hour = n('hour') % 24;
    return Date.UTC(n('year'), n('month') - 1, n('day'), hour, n('minute'), n('second'));
}

/**
 * The instants at which the wall clock in `timeZone` reads `day` at
 * `minute`: none in a gap, two in an overlap, one otherwise; ascending.
 */
export function instantsOfLocalTime(timeZone: string, day: EpochDay, minute: number): number[] {
    const local = day * MS_PER_DAY + minute * MS_PER_MINUTE;
    const out = new Set<number>();
    // A zone's offset changes at most once in a few hours, so the offsets
    // twelve hours either side cover both readings of an overlap.
    for (const probe of [local - 12 * 3_600_000, local, local + 12 * 3_600_000]) {
        const offset = wallClockMs(timeZone, probe) - probe;
        const candidate = local - offset;
        if (wallClockMs(timeZone, candidate) === local) out.add(candidate);
    }
    return [...out].sort((a, b) => a - b);
}

/**
 * The instant a schedule fires on `day`: its time, or the next valid quarter
 * hour after a gap, the first instant of an overlap. `null` when no quarter
 * hour of the day's rest exists (no zone has such a gap).
 */
export function fireInstantOn(timeZone: string, day: EpochDay, minute: number): number | null {
    for (let m = minute; m < 24 * 60; m += 15) {
        const instants = instantsOfLocalTime(timeZone, day, m);
        if (instants.length > 0) return instants[0]!;
    }
    return null;
}

/** The day of the month of an epoch day (1 to 31). */
function dayOfMonth(day: EpochDay): number {
    return Number(fromEpochDay(day).slice(8, 10));
}

/** Does the schedule fire on this local day? */
export function firesOnDay(schedule: RecurringSchedule, calendar: CompiledCalendar, day: EpochDay): boolean {
    switch (schedule.frequency) {
        case 'DAILY':
            return true;
        case 'WORKING_DAYS':
            return isWorkingDay(calendar, day);
        case 'WEEKLY':
            return (schedule.weekdays ?? []).includes(isoWeekday(day));
        case 'MONTHLY':
            return schedule.dayOfMonth === 'LAST' ? dayOfMonth(day + 1) === 1 : dayOfMonth(day) === schedule.dayOfMonth;
    }
}

/** The local day an instant falls on in `timeZone`. */
function localDayOf(timeZone: string, instant: number): EpochDay {
    return Math.floor(wallClockMs(timeZone, instant) / MS_PER_DAY);
}

/**
 * The first fire strictly after `after`; `null` when the schedule matches no
 * day in the next 400 (which no valid schedule does).
 */
export function nextRecurringFire(schedule: RecurringSchedule, on: RecurringCalendar, after: Date): Date | null {
    const minute = minuteOfDay(schedule.time);
    const t0 = after.getTime();
    const first = localDayOf(on.timeZone, t0) - 1;
    for (let day = first; day <= first + SEARCH_DAYS; day++) {
        if (!firesOnDay(schedule, on.calendar, day)) continue;
        const at = fireInstantOn(on.timeZone, day, minute);
        if (at !== null && at > t0) return new Date(at);
    }
    return null;
}

/**
 * The sweep's catch-up (decision 620): of the fires due since `nextFireAt`
 * (inclusive) and not after `now`, the latest, when it is within 24 hours of
 * `now`; `null` otherwise (an older one is skipped).
 */
export function latestMissedFire(schedule: RecurringSchedule, on: RecurringCalendar, nextFireAt: Date, now: Date): Date | null {
    const floor = Math.max(nextFireAt.getTime(), now.getTime() - RECURRING_CATCH_UP_MS);
    let latest: Date | null = null;
    let cursor = new Date(floor - 1);
    // At most once a day: within 24 hours there are at most two fires.
    for (let i = 0; i < 4; i++) {
        const next = nextRecurringFire(schedule, on, cursor);
        if (!next || next.getTime() > now.getTime()) break;
        latest = next;
        cursor = next;
    }
    return latest;
}
