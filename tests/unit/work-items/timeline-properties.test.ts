/**
 * The timeline read model's properties (Hardening H3: "cycles refused,
 * results stable under input reordering"; docs/scheduling.md, "Hardening
 * H3"). The engine's own properties are `tests/unit/domain/schedule-
 * properties.test.ts`; these hold the layer every caller goes through: the
 * browser runs `computeTimelineSchedule` over the read's rows in whatever
 * order the server's reads returned them, and builds the chart and the table
 * from them (`buildTimelineModel`). Neither may depend on that order, and a
 * cycle among the rows is refused with the same cycle named whatever the
 * order. Since decision 418 the read carries no engine result: the schedule
 * the browser computes from the answer equals the one the server used to
 * send with it.
 */
import fc from 'fast-check';

import type { WorkflowStateCategory } from '@prisma/client';

import {
    computeTimelineSchedule,
    scheduleInputOf,
    scheduleTimeline,
    type ScheduledTimeline,
    type TimelineCalendar,
    type TimelineData,
    type TimelineEdge,
    type TimelineRow,
} from '@/lib/work-items/timeline';
import { buildTimelineModel } from '@/components/work-items/timeline/timeline-model';
import { fromEpochDay } from '@/app-layer/domain/schedule/calendar';

const AS_OF = 20_514; // 2026-03-02, a Monday
const CATEGORIES: WorkflowStateCategory[] = ['BACKLOG', 'UNSTARTED', 'UNSTARTED', 'STARTED', 'DONE', 'CANCELLED'];
const PROJECTS = [
    { id: 'p1', name: 'Platform', keyPrefix: 'PL', dueDate: fromEpochDay(AS_OF + 60), archived: false },
    { id: 'p2', name: 'Mobile', keyPrefix: 'MO', dueDate: null, archived: false },
];
const MILESTONES = [
    { id: 'm1', projectId: 'p1', name: 'Beta', dueDate: fromEpochDay(AS_OF + 25), sortKey: 'a' },
    { id: 'm2', projectId: 'p2', name: 'Launch', dueDate: fromEpochDay(AS_OF + 40), sortKey: 'a' },
];

const day = (offset: number | null) => (offset === null ? null : fromEpochDay(AS_OF + offset));
const id = (i: number) => `r${String(i).padStart(2, '0')}`;

const calendarArb = (cid: string, teamId: string | null): fc.Arbitrary<TimelineCalendar> =>
    fc.record({
        id: fc.constant(cid),
        teamId: fc.constant(teamId),
        timeZone: fc.constantFrom('Europe/Sofia', 'Australia/Sydney', 'America/Santiago'),
        workingWeekdays: fc.uniqueArray(fc.integer({ min: 1, max: 7 }), { minLength: 1, maxLength: 7 }) as fc.Arbitrary<TimelineCalendar['workingWeekdays']>,
        holidays: fc.uniqueArray(fc.integer({ min: -20, max: 120 }).map((d) => day(d)!), { maxLength: 8 }),
    });

interface Drawn {
    data: TimelineData;
    /** A forward order of the rows: an edge with a later `from` closes a cycle. */
    order: number[];
}

const dataArb: fc.Arbitrary<Drawn> = fc
    .record({
        calendars: fc.tuple(calendarArb('cal-ws', null), calendarArb('cal-t1', 't1'), calendarArb('cal-t2', 't2')),
        n: fc.integer({ min: 1, max: 25 }),
    })
    .chain(({ calendars, n }) =>
        fc.record({
            calendars: fc.constant(calendars),
            rows: fc.tuple(
                ...Array.from({ length: n }, (_, i) =>
                    fc
                        .record({
                            project: fc.integer({ min: 0, max: 1 }),
                            category: fc.constantFrom(...CATEGORIES),
                            parent: i === 0 ? fc.constant(null) : fc.option(fc.integer({ min: 0, max: i - 1 }), { nil: null, freq: 3 }),
                            start: fc.option(fc.integer({ min: -20, max: 80 }), { nil: null, freq: 3 }),
                            length: fc.option(fc.integer({ min: 0, max: 12 }), { nil: null, freq: 4 }),
                            actual: fc.integer({ min: -30, max: 0 }),
                            milestone: fc.boolean(),
                            context: fc.integer({ min: 0, max: 9 }).map((k) => k === 0),
                            calendar: fc.integer({ min: 0, max: 2 }),
                        })
                        .map((r) => r),
                ),
            ),
            order: fc.shuffledSubarray(Array.from({ length: n }, (_, i) => i), { minLength: n, maxLength: n }),
            pairs: fc.array(fc.tuple(fc.integer({ min: 0, max: n - 1 }), fc.integer({ min: 0, max: n - 1 })), { maxLength: n * 2 }),
        }),
    )
    .map(({ calendars, rows: drawn, order, pairs }) => {
        const rows: TimelineRow[] = drawn.map((r, i) => {
            const project = PROJECTS[r.project]!;
            // A parent in the same project only (a composite key holds that in the database).
            const parent = r.parent !== null && drawn[r.parent]!.project === r.project ? id(r.parent) : null;
            const due = r.length === null ? null : (r.start ?? 0) + r.length;
            const done = r.category === 'DONE';
            const started = r.category === 'STARTED' || done;
            return {
                id: id(i),
                key: `${project.keyPrefix}-${i + 1}`,
                title: `Item ${i + 1}`,
                projectId: project.id,
                teamId: `t${r.project + 1}`,
                typeId: 'ty',
                stateCategory: r.category,
                assigneeId: null,
                parentId: parent,
                // Unique per project, as the fractional index keeps it.
                sortKey: `k${String((i * 7919) % 1000).padStart(3, '0')}${i}`,
                startDate: day(r.start),
                dueDate: day(due),
                actualStart: started ? day(r.actual) : null,
                actualFinish: done ? day(r.actual + 2) : null,
                milestoneId: r.milestone ? MILESTONES[r.project]!.id : null,
                calendarId: calendars[r.calendar]!.id,
                version: 1,
                context: r.context,
            };
        });
        const rank = new Map(order.map((item, pos) => [item, pos]));
        const edges: TimelineEdge[] = [];
        for (const [k, [a, b]] of pairs.entries()) {
            if (a === b) continue;
            const [x, y] = rank.get(a)! < rank.get(b)! ? [a, b] : [b, a];
            // Duplicates kept on purpose: the read may return a pair twice (two relation rows), and one edge is passed.
            edges.push({ id: `e${k}`, fromId: id(x), toId: id(y) });
        }
        const data: TimelineData = {
            asOf: fromEpochDay(AS_OF),
            rows,
            edges,
            calendars: [...calendars],
            milestones: MILESTONES,
            projects: PROJECTS,
            hiddenDependencies: 0,
            omittedContextRows: 0,
        };
        return { data, order };
    });

/** A deterministic shuffle from a list of random keys. */
function shuffle<T>(xs: readonly T[], keys: readonly number[]): T[] {
    return xs.map((x, i) => [keys[i % Math.max(1, keys.length)]! + i / 1e6, x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
}

function reordered(data: TimelineData, keys: readonly number[]): TimelineData {
    const back = [...keys].reverse();
    return {
        ...data,
        rows: shuffle(data.rows, keys),
        edges: shuffle(data.edges, back),
        calendars: shuffle(data.calendars, keys).map((c) => ({ ...c, holidays: shuffle(c.holidays, back), workingWeekdays: shuffle(c.workingWeekdays, keys) })),
        milestones: shuffle(data.milestones, back),
        projects: shuffle(data.projects, keys),
    };
}

const keysArb = fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: 1, maxLength: 40 });

describe('the timeline read model: stable under reordering (H3)', () => {
    it('the schedule is the same whatever order the rows, relations, calendars, holidays, milestones and projects arrive in', () => {
        fc.assert(
            fc.property(dataArb, keysArb, ({ data }, keys) => {
                expect(computeTimelineSchedule(reordered(data, keys))).toEqual(computeTimelineSchedule(data));
            }),
            { numRuns: 300 },
        );
    });

    it('the chart, the table, the "No dates" list and the summary are the same too', () => {
        fc.assert(
            fc.property(dataArb, keysArb, fc.boolean(), ({ data }, keys, showCriticalPath) => {
                const shuffled = reordered(data, keys);
                const a = buildTimelineModel({ ...data, schedule: computeTimelineSchedule(data) }, { showCriticalPath });
                const b = buildTimelineModel({ ...shuffled, schedule: computeTimelineSchedule(shuffled) }, { showCriticalPath });
                expect(b).toEqual(a);
            }),
            { numRuns: 200 },
        );
    });

    it('draws mostly schedulable timelines (a relation into a summary can close a cycle through its leaves, decision 186)', () => {
        const drawn = fc.sample(dataArb, { numRuns: 200, seed: 3_101 });
        expect(drawn.filter((d) => computeTimelineSchedule(d.data).ok).length).toBeGreaterThan(120);
    });
});

describe("the browser's schedule is the server's (decision 418)", () => {
    /** What the route answered before decision 418, as the browser parsed it: the read and the engine's result over it. */
    const oldAnswer = (data: TimelineData): ScheduledTimeline => JSON.parse(JSON.stringify({ ...data, schedule: computeTimelineSchedule(data) })) as ScheduledTimeline;
    /** What the route answers now, as the browser parses it, scheduled there. */
    const newAnswer = (data: TimelineData): ScheduledTimeline => scheduleTimeline(JSON.parse(JSON.stringify(data)) as TimelineData);

    it('the schedule computed from the parsed read equals the one the server sent, refusals (CYCLE, TOO_LARGE) included', () => {
        fc.assert(
            fc.property(dataArb, ({ data }) => {
                expect(newAnswer(data).schedule).toEqual(oldAnswer(data).schedule);
            }),
            { numRuns: 300 },
        );
    });

    it('and so does everything drawn from it: the chart, the table, the "No dates" list, the summary and the refusal', () => {
        fc.assert(
            fc.property(dataArb, fc.boolean(), ({ data }, showCriticalPath) => {
                expect(buildTimelineModel(newAnswer(data), { showCriticalPath })).toEqual(buildTimelineModel(oldAnswer(data), { showCriticalPath }));
            }),
            { numRuns: 200 },
        );
    });

    it('runs once per answer, and never trusts a result the input already carries', () => {
        const [{ data }] = fc.sample(dataArb, { numRuns: 1, seed: 418 });
        const first = scheduleTimeline(data!);
        expect(scheduleTimeline(data!)).toBe(first);
        expect(scheduleTimeline(first)).toBe(first);
        const stale = { ...data!, schedule: { ok: false as const, error: 'TOO_LARGE' as const, items: 0, limit: 0 } };
        expect(scheduleTimeline(stale).schedule).toEqual(computeTimelineSchedule(data!));
        expect(Object.keys(scheduleTimeline(stale)).sort()).toEqual([...Object.keys(data!), 'schedule'].sort());
    });
});

describe('the timeline read model: cycles refused (H3)', () => {
    it('a relation closing a cycle among scheduled rows is refused, naming a real cycle, the same one whatever the order', () => {
        fc.assert(
            fc.property(dataArb, keysArb, fc.nat(), ({ data, order }, keys, pick) => {
                // Two rows the engine schedules as leaves (not cancelled, not a summary): join them both ways through the order.
                const parents = new Set(data.rows.map((r) => r.parentId).filter(Boolean));
                const leaves = order.filter((i) => data.rows[i]!.stateCategory !== 'CANCELLED' && !parents.has(id(i)));
                fc.pre(leaves.length >= 2);
                const a = leaves[pick % leaves.length]!;
                const b = leaves[(pick + 1) % leaves.length]!;
                fc.pre(a !== b);
                const cyclic: TimelineData = {
                    ...data,
                    edges: [...data.edges, { id: 'back-1', fromId: id(a), toId: id(b) }, { id: 'back-2', fromId: id(b), toId: id(a) }],
                };
                const r = computeTimelineSchedule(cyclic);
                expect(r.ok).toBe(false);
                if (r.ok || r.error !== 'CYCLE') throw new Error(`expected CYCLE, got ${JSON.stringify(r).slice(0, 200)}`);
                // The cycle named is one: each item blocks the next through a relation passed to the engine, from it or a summary
                // above it to the next or a summary above that (a relation into a summary applies to its leaves, decision 186).
                const input = scheduleInputOf(cyclic);
                const parentOf = new Map(input.items.map((i) => [i.id, i.parentId]));
                const selfAndAbove = (x: string) => {
                    const out = new Set<string>();
                    for (let at: string | null | undefined = x; at; at = parentOf.get(at)) out.add(at);
                    return out;
                };
                const cycle = r.cycle;
                expect(cycle.length).toBeGreaterThanOrEqual(2);
                for (let i = 0; i < cycle.length; i++) {
                    const from = selfAndAbove(cycle[i]!);
                    const to = selfAndAbove(cycle[(i + 1) % cycle.length]!);
                    expect(input.edges.some((e) => from.has(e.from) && to.has(e.to))).toBe(true);
                }
                // Whatever order the read returned, the same refusal, and the chart says it with the same keys.
                const shuffled = reordered(cyclic, keys);
                expect(computeTimelineSchedule(shuffled)).toEqual(r);
                const model = buildTimelineModel({ ...shuffled, schedule: computeTimelineSchedule(shuffled) }, { showCriticalPath: true });
                expect(model).toEqual(buildTimelineModel({ ...cyclic, schedule: r }, { showCriticalPath: true }));
                expect(model.ok).toBe(false);
            }),
            { numRuns: 300 },
        );
    });
});
