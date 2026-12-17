/**
 * The date triggers' arithmetic (sub-phase 5.1d; docs/porting/maps/5.1.md,
 * "The event contract" and "Jobs"; owner decision 620). Pure, date-only: an
 * entity's date is an epoch day and is never passed through a time zone.
 *
 * A rule on `WORK_ITEM_DUE`, `CYCLE_STARTED` or `MILESTONE_DUE` fires on the
 * day `date + offsetDays`. The daily sweep fires every entity whose fire day
 * is today or within the catch-up before it, so a sweep that did not run one
 * night is made up the next; the execution's key names the entity's own date
 * (`<entityId>:<date>`, the map's rule 5), so a second sweep, or the catch-up,
 * never fires the same rule for the same entity and date twice, and a date
 * that moves fires again on the new one.
 *
 * Copied in idea from inflect-compliance `src/app-layer/jobs/schedule-trigger-sweep.ts`
 * at 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1): `dueWindow`,
 * `catchUpWindow` and the key on the entity's own day, re-expressed over
 * epoch days with offsets on both sides of the date.
 */
import { fromEpochDay, toEpochDay, type EpochDay } from '../schedule/calendar';

/** Days before today a missed fire is still made up: one sweep missed (the recurrence job's 24 hours). */
export const DATE_SWEEP_CATCH_UP_DAYS = 1;

/** The entity dates (inclusive) whose fire day falls in `[today - catch-up, today]`. */
export function entityDateWindow(today: EpochDay, offsetDays: number, catchUpDays = DATE_SWEEP_CATCH_UP_DAYS): { from: EpochDay; to: EpochDay } {
    return { from: today - catchUpDays - offsetDays, to: today - offsetDays };
}

/** Does an entity dated `date` fire today, or within the catch-up? */
export function dateFiresBy(date: EpochDay, offsetDays: number, today: EpochDay, catchUpDays = DATE_SWEEP_CATCH_UP_DAYS): boolean {
    const w = entityDateWindow(today, offsetDays, catchUpDays);
    return date >= w.from && date <= w.to;
}

/** The day an entity dated `date` fires. */
export function fireDayOf(date: EpochDay, offsetDays: number): EpochDay {
    return date + offsetDays;
}

/** The stable key of one entity's fire: its id and its own date (rule 5). */
export function dateTriggerStableKey(entityId: string, date: Date | string): string {
    return `${entityId}:${fromEpochDay(toEpochDay(date))}`;
}
