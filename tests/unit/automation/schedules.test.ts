/**
 * Date triggers and recurring rules (sub-phase 5.1d; docs/porting/maps/5.1.md,
 * "Date triggers" and "Recurring rules"; owner decisions 620, 632 and 633):
 * the schedule's schema, the date sweep's window, when a recurring rule fires
 * (daylight saving in both hemispheres, the Chatham Islands' 45-minute
 * offset, at most once a day, the catch-up) and how fires are spread over the
 * hourly limits. Fixed cases first, then properties.
 */
import fc from 'fast-check';

import { dateFiresBy, dateTriggerStableKey, entityDateWindow, fireDayOf } from '@/app-layer/domain/automation/date-triggers';
import { firesOnDay, latestMissedFire, nextRecurringFire, RECURRING_CATCH_UP_MS, type RecurringCalendar } from '@/app-layer/domain/automation/recurring';
import { compileCalendar, defaultCalendar, toEpochDay } from '@/app-layer/domain/schedule/calendar';
import { fireDelayMs, FIRES_PER_RULE_HOUR, FIRES_PER_WORKSPACE_HOUR } from '@/app-layer/jobs/automation-schedules';
import {
    isDateTrigger,
    isScheduleTrigger,
    parseScheduleConfig,
    QUARTER_HOUR,
    RecurringScheduleSchema,
    ScheduleConfigSchema,
    scheduleKindFor,
    type RecurringSchedule,
} from '@/lib/automation/schedule';

jest.mock('@/app-layer/jobs/queue', () => ({ enqueue: jest.fn() }));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function on(timeZone: string, calendar = defaultCalendar()): RecurringCalendar {
    return { timeZone, calendar };
}

function daily(time: string): RecurringSchedule {
    return { kind: 'RECURRING', frequency: 'DAILY', time };
}

/** The local wall clock of an instant, `YYYY-MM-DD HH:MM`. */
function local(timeZone: string, d: Date): string {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(d);
    const p = (t: string) => parts.find((x) => x.type === t)!.value;
    return `${p('year')}-${p('month')}-${p('day')} ${p('hour')}:${p('minute')}`;
}

describe('the schedule schema', () => {
    it('takes a date offset and a recurring schedule, strictly', () => {
        expect(ScheduleConfigSchema.parse({ kind: 'DATE', offsetDays: -3 })).toEqual({ kind: 'DATE', offsetDays: -3 });
        expect(ScheduleConfigSchema.safeParse({ kind: 'DATE', offsetDays: 366 }).success).toBe(false);
        expect(ScheduleConfigSchema.safeParse({ kind: 'DATE', offsetDays: 1.5 }).success).toBe(false);
        expect(ScheduleConfigSchema.safeParse({ kind: 'DATE', offsetDays: 0, extra: true }).success).toBe(false);
        expect(RecurringScheduleSchema.parse({ kind: 'RECURRING', frequency: 'WEEKLY', time: '08:45', weekdays: [1, 5] })).toMatchObject({ weekdays: [1, 5] });
        expect(RecurringScheduleSchema.parse({ kind: 'RECURRING', frequency: 'MONTHLY', time: '00:00', dayOfMonth: 'LAST' })).toMatchObject({ dayOfMonth: 'LAST' });
    });

    it('refuses a time off the quarter hour, and the days that do not go with the frequency', () => {
        for (const time of ['09:10', '24:00', '9:00', '09:00:00', '23:59']) expect(QUARTER_HOUR.test(time)).toBe(false);
        for (const time of ['00:00', '09:15', '12:30', '23:45']) expect(QUARTER_HOUR.test(time)).toBe(true);
        expect(RecurringScheduleSchema.safeParse({ kind: 'RECURRING', frequency: 'WEEKLY', time: '09:00' }).success).toBe(false);
        expect(RecurringScheduleSchema.safeParse({ kind: 'RECURRING', frequency: 'DAILY', time: '09:00', weekdays: [1] }).success).toBe(false);
        expect(RecurringScheduleSchema.safeParse({ kind: 'RECURRING', frequency: 'MONTHLY', time: '09:00' }).success).toBe(false);
        expect(RecurringScheduleSchema.safeParse({ kind: 'RECURRING', frequency: 'MONTHLY', time: '09:00', dayOfMonth: 29 }).success).toBe(false);
        expect(RecurringScheduleSchema.safeParse({ kind: 'RECURRING', frequency: 'HOURLY', time: '09:00' }).success).toBe(false);
    });

    it('names which trigger takes which schedule, and reads a stored one back or nothing', () => {
        expect(['WORK_ITEM_DUE', 'CYCLE_STARTED', 'MILESTONE_DUE'].every(isDateTrigger)).toBe(true);
        expect(isScheduleTrigger('RULE_SCHEDULE_FIRED')).toBe(true);
        expect(isScheduleTrigger('WORK_ITEM_CREATED')).toBe(false);
        expect(scheduleKindFor('WORK_ITEM_DUE')).toBe('DATE');
        expect(scheduleKindFor('RULE_SCHEDULE_FIRED')).toBe('RECURRING');
        expect(scheduleKindFor('COMMENT_ADDED')).toBeNull();
        expect(parseScheduleConfig({ kind: 'DATE', offsetDays: 2 })).toEqual({ kind: 'DATE', offsetDays: 2 });
        expect(parseScheduleConfig({ kind: 'DATE' })).toBeNull();
        expect(parseScheduleConfig(null)).toBeNull();
    });
});

describe('the date sweep', () => {
    const today = toEpochDay('2027-03-10');

    it('fires an entity on its date plus the offset, and yesterday’s as the catch-up', () => {
        // On the day.
        expect(entityDateWindow(today, 0)).toEqual({ from: today - 1, to: today });
        // Two days before: the entity is dated two days from today.
        expect(entityDateWindow(today, -2)).toEqual({ from: today + 1, to: today + 2 });
        // A day after: the entity was dated yesterday.
        expect(entityDateWindow(today, 1)).toEqual({ from: today - 2, to: today - 1 });
        expect(dateFiresBy(today + 2, -2, today)).toBe(true);
        expect(dateFiresBy(today + 3, -2, today)).toBe(false);
        expect(fireDayOf(today + 2, -2)).toBe(today);
        expect(dateTriggerStableKey('w1', new Date('2027-03-12T00:00:00Z'))).toBe('w1:2027-03-12');
    });

    it('every entity fires on exactly the two sweeps that cover its fire day', () => {
        fc.assert(
            fc.property(fc.integer({ min: 0, max: 40_000 }), fc.integer({ min: -365, max: 365 }), (date, offset) => {
                const fire = fireDayOf(date, offset);
                const sweeps = [fire - 3, fire - 2, fire - 1, fire, fire + 1, fire + 2, fire + 3].filter((t) => dateFiresBy(date, offset, t));
                expect(sweeps).toEqual([fire, fire + 1]);
            }),
        );
    });
});

describe('a recurring rule’s fires', () => {
    it('fires at the local time in the calendar’s zone', () => {
        const at = nextRecurringFire(daily('09:00'), on('Europe/Sofia'), new Date('2027-01-15T12:00:00Z'))!;
        expect(at.toISOString()).toBe('2027-01-16T07:00:00.000Z');
        expect(local('Europe/Sofia', at)).toBe('2027-01-16 09:00');
        // Strictly after: a fire at exactly `after` is the next day's.
        expect(nextRecurringFire(daily('09:00'), on('Europe/Sofia'), at)!.toISOString()).toBe('2027-01-17T07:00:00.000Z');
    });

    it('moves a fire in the spring gap to the next quarter hour that exists, and fires once in the autumn overlap', () => {
        // Europe/Sofia: 2027-03-28 03:00 → 04:00.
        const gap = nextRecurringFire(daily('03:30'), on('Europe/Sofia'), new Date('2027-03-27T12:00:00Z'))!;
        expect(local('Europe/Sofia', gap)).toBe('2027-03-28 04:00');
        // America/New_York: 2027-03-14 02:00 → 03:00.
        expect(local('America/New_York', nextRecurringFire(daily('02:15'), on('America/New_York'), new Date('2027-03-13T12:00:00Z'))!)).toBe('2027-03-14 03:00');
        // Europe/Sofia: 2027-10-31 04:00 → 03:00; 03:30 happens twice and fires at the first.
        const overlap = nextRecurringFire(daily('03:30'), on('Europe/Sofia'), new Date('2027-10-30T12:00:00Z'))!;
        expect(overlap.toISOString()).toBe('2027-10-31T00:30:00.000Z');
        expect(nextRecurringFire(daily('03:30'), on('Europe/Sofia'), overlap)!.toISOString()).toBe('2027-11-01T01:30:00.000Z');
        // Australia/Sydney, the southern spring: 2027-10-03 02:00 → 03:00.
        expect(local('Australia/Sydney', nextRecurringFire(daily('02:45'), on('Australia/Sydney'), new Date('2027-10-02T00:00:00Z'))!)).toBe('2027-10-03 03:00');
    });

    it('reads the Chatham Islands’ quarter-hour offset', () => {
        const at = nextRecurringFire(daily('09:00'), on('Pacific/Chatham'), new Date('2027-05-31T12:00:00Z'))!;
        expect(local('Pacific/Chatham', at)).toBe('2027-06-01 09:00');
        expect(at.toISOString()).toBe('2027-05-31T20:15:00.000Z');
    });

    it('counts working days on the calendar, weekdays and the month’s last day', () => {
        const calendar = compileCalendar({ id: 'c', workingWeekdays: [1, 2, 3, 4, 5], holidays: [toEpochDay('2027-03-03')] });
        const wd: RecurringSchedule = { kind: 'RECURRING', frequency: 'WORKING_DAYS', time: '09:00' };
        expect(firesOnDay(wd, calendar, toEpochDay('2027-03-03'))).toBe(false);
        expect(firesOnDay(wd, calendar, toEpochDay('2027-03-06'))).toBe(false);
        expect(firesOnDay(wd, calendar, toEpochDay('2027-03-04'))).toBe(true);
        // Tuesday 2027-03-02, after nine: Wednesday is a holiday, so Thursday.
        expect(nextRecurringFire(wd, on('UTC', calendar), new Date('2027-03-02T10:00:00Z'))!.toISOString()).toBe('2027-03-04T09:00:00.000Z');
        const last: RecurringSchedule = { kind: 'RECURRING', frequency: 'MONTHLY', time: '18:00', dayOfMonth: 'LAST' };
        expect(nextRecurringFire(last, on('UTC'), new Date('2027-02-01T00:00:00Z'))!.toISOString()).toBe('2027-02-28T18:00:00.000Z');
        const weekly: RecurringSchedule = { kind: 'RECURRING', frequency: 'WEEKLY', time: '07:15', weekdays: [7] };
        expect(nextRecurringFire(weekly, on('UTC'), new Date('2027-03-01T00:00:00Z'))!.toISOString()).toBe('2027-03-07T07:15:00.000Z');
    });

    const zones = ['UTC', 'Europe/Sofia', 'America/New_York', 'Australia/Sydney', 'Pacific/Chatham'];
    const schedules = fc.oneof(
        fc.record({ kind: fc.constant('RECURRING' as const), frequency: fc.constant('DAILY' as const), time: fc.constantFrom('00:00', '01:45', '02:30', '03:00', '09:15', '23:45') }),
        fc.record({ kind: fc.constant('RECURRING' as const), frequency: fc.constant('WORKING_DAYS' as const), time: fc.constantFrom('02:15', '08:00', '17:30') }),
        fc.record({
            kind: fc.constant('RECURRING' as const),
            frequency: fc.constant('WEEKLY' as const),
            time: fc.constantFrom('02:45', '12:00'),
            weekdays: fc.uniqueArray(fc.integer({ min: 1, max: 7 }), { minLength: 1, maxLength: 7 }),
        }),
        fc.record({
            kind: fc.constant('RECURRING' as const),
            frequency: fc.constant('MONTHLY' as const),
            time: fc.constantFrom('03:30', '22:00'),
            dayOfMonth: fc.oneof(fc.integer({ min: 1, max: 28 }), fc.constant('LAST' as const)),
        }),
    );
    const instants = fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2030, 0, 1) }).map((t) => new Date(t));

    it('a fire is strictly later, on a quarter hour, and on a later local day than the one before (at most once a day)', () => {
        fc.assert(
            fc.property(schedules, fc.constantFrom(...zones), instants, (schedule, zone, after) => {
                const cal = on(zone);
                const a = nextRecurringFire(schedule, cal, after)!;
                expect(a.getTime()).toBeGreaterThan(after.getTime());
                expect(a.getTime() % (15 * 60_000)).toBe(0);
                const b = nextRecurringFire(schedule, cal, a)!;
                expect(local(zone, b).slice(0, 10) > local(zone, a).slice(0, 10)).toBe(true);
                // Nothing fires between `after` and the fire found.
                expect(nextRecurringFire(schedule, cal, new Date(a.getTime() - 1))!.getTime()).toBe(a.getTime());
            }),
            { numRuns: 300 },
        );
    });

    it('the catch-up fires only the latest missed time, never one older than 24 hours, never one past now', () => {
        fc.assert(
            fc.property(schedules, fc.constantFrom(...zones), instants, fc.integer({ min: 0, max: 5 * 24 * 60 }), (schedule, zone, start, minutesLater) => {
                const cal = on(zone);
                const next = nextRecurringFire(schedule, cal, start)!;
                const now = new Date(next.getTime() + minutesLater * 60_000);
                const missed = latestMissedFire(schedule, cal, next, now);
                if (missed === null) {
                    // Nothing due within the last 24 hours.
                    const recent = nextRecurringFire(schedule, cal, new Date(Math.max(next.getTime(), now.getTime() - RECURRING_CATCH_UP_MS) - 1))!;
                    expect(recent.getTime()).toBeGreaterThan(now.getTime());
                    return;
                }
                expect(missed.getTime()).toBeLessThanOrEqual(now.getTime());
                expect(missed.getTime()).toBeGreaterThanOrEqual(Math.max(next.getTime(), now.getTime() - RECURRING_CATCH_UP_MS));
                // It is the latest: the fire after it is past now.
                expect(nextRecurringFire(schedule, cal, missed)!.getTime()).toBeGreaterThan(now.getTime());
            }),
            { numRuns: 300 },
        );
    });

    it('a rule due at its time fires it, and one not yet due fires nothing', () => {
        const s = daily('09:00');
        const cal = on('UTC');
        const due = new Date('2027-04-01T09:00:00Z');
        expect(latestMissedFire(s, cal, due, due)!.toISOString()).toBe(due.toISOString());
        expect(latestMissedFire(s, cal, due, new Date(due.getTime() - 1))).toBeNull();
        expect(latestMissedFire(s, cal, due, new Date(due.getTime() + 3 * DAY + HOUR))!.toISOString()).toBe('2027-04-04T09:00:00.000Z');
    });
});

describe('spreading a sweep’s fires over the hourly limits', () => {
    it('waits whole hours past each rule’s and workspace’s hourly share', () => {
        expect(fireDelayMs(0, 0)).toBe(0);
        expect(fireDelayMs(FIRES_PER_RULE_HOUR - 1, 0)).toBe(0);
        expect(fireDelayMs(FIRES_PER_RULE_HOUR, 0)).toBe(HOUR);
        expect(fireDelayMs(0, FIRES_PER_WORKSPACE_HOUR)).toBe(HOUR);
        expect(fireDelayMs(2 * FIRES_PER_RULE_HOUR, FIRES_PER_WORKSPACE_HOUR)).toBe(2 * HOUR);
        // Below the engine's default limits (500 a rule and 5,000 a workspace an hour, decision 622).
        expect(FIRES_PER_RULE_HOUR).toBeLessThan(500);
        expect(FIRES_PER_WORKSPACE_HOUR).toBeLessThan(5000);
    });

    it('no hour receives more than its share', () => {
        fc.assert(
            fc.property(fc.integer({ min: 1, max: 3000 }), (n) => {
                const perHour = new Map<number, number>();
                for (let i = 0; i < n; i++) perHour.set(fireDelayMs(i, i), (perHour.get(fireDelayMs(i, i)) ?? 0) + 1);
                for (const count of perHour.values()) expect(count).toBeLessThanOrEqual(FIRES_PER_RULE_HOUR);
            }),
        );
    });
});
