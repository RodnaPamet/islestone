/**
 * A rule's schedule against the workspace's calendars (sub-phase 5.1d;
 * docs/porting/maps/5.1.md, "Recurring rules"; owner decisions 620 and 632).
 *
 * A recurring rule's time is read in its calendar's zone and `WORKING_DAYS`
 * counts that calendar's working weekdays and holidays: a project's rule on
 * its project's team's calendar, a workspace rule on the workspace's
 * (`resolveWorkingCalendars`, ADR 0010 §5; never a second working-day count).
 * `nextFireFor` is what a save and the recurring sweep both store.
 *
 * Written fresh for Islestone.
 */
import type { PrismaTx } from '@/lib/db-context';
import type { RecurringSchedule, ScheduleConfig } from '@/lib/automation/schedule';

import { nextRecurringFire, type RecurringCalendar } from '../domain/automation/recurring';
import { ProjectRepository } from '../repositories/ProjectRepository';
import type { RequestContext } from '../types';
import { resolveWorkingCalendars } from './working-calendar';

/** The calendar a rule's schedule counts on: its project's team's, else the workspace's. */
export async function recurringCalendarFor(db: PrismaTx, ctx: RequestContext, projectId: string | null): Promise<RecurringCalendar> {
    const project = projectId ? await ProjectRepository.getAny(db, ctx, projectId) : null;
    const teamId = project?.teamId ?? null;
    const set = await resolveWorkingCalendars(db, ctx, teamId ? [teamId] : []);
    const cal = set.forTeam(teamId);
    return { timeZone: cal.timeZone, calendar: cal.compiled };
}

/**
 * The next fire a rule stores (decision 620): an On recurring rule's first
 * time strictly after `after`, else `null` (a date trigger, an event trigger,
 * or a rule not On has none).
 */
export async function nextFireFor(
    db: PrismaTx,
    ctx: RequestContext,
    rule: { triggerEvent: string; status: string; projectId: string | null; schedule: ScheduleConfig | null },
    after: Date,
): Promise<Date | null> {
    if (rule.status !== 'ENABLED' || rule.triggerEvent !== 'RULE_SCHEDULE_FIRED' || rule.schedule?.kind !== 'RECURRING') return null;
    return nextRecurringFire(rule.schedule as RecurringSchedule, await recurringCalendarFor(db, ctx, rule.projectId), after);
}
