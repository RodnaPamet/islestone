/**
 * Placing a changed item in what a tab shows (sub-phase 4.3b; owner decision
 * 430): what `live-place.ts` makes of a loaded list after a change is what a
 * refetch of that list would show (its loaded prefix), or it asks the list
 * route, or it says the list must be read again. Never a third answer.
 */
import fc from 'fast-check';

import { compareRows, type WorkItemListFilters } from '@/components/work-items/data/list-filters';
import {
    clientOrdered,
    mayHoldProject,
    planCalendarChange,
    planChanges,
    planListChange,
    planListChanges,
    planTimelineChange,
    type RowChange,
} from '@/components/work-items/data/live-place';
import type { CalendarResponse } from '@/lib/work-items/calendar';
import type { TimelineData } from '@/lib/work-items/timeline';
import type { WorkItemPage, WorkItemRow } from '@/lib/work-items/types';

function row(id: string, over: Partial<WorkItemRow> = {}): WorkItemRow {
    return {
        id,
        key: id,
        number: 1,
        title: id,
        projectId: 'p1',
        teamId: 't1',
        typeId: 'ty1',
        stateId: 'todo',
        stateCategory: 'UNSTARTED',
        priority: 'NONE',
        assigneeId: null,
        createdByUserId: 'u-ada',
        parentId: null,
        cycleId: null,
        milestoneId: null,
        sortKey: 'm',
        startDate: null,
        dueDate: null,
        version: 1,
        labelIds: [],
        customFields: {},
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
        ...over,
    };
}

const ids = (p: WorkItemPage[]) => p.flatMap((x) => x.items.map((r) => r.id));
const page = (rows: WorkItemRow[], more = false): WorkItemPage => ({ items: rows, pageInfo: { hasNextPage: more } });

// ─── The server, as a refetch would answer ───────────────────────────

/** What the server knows and the row does not carry: whether the free text matches. */
type ServerRow = WorkItemRow & { textMatches: boolean };

function serverHolds(filters: WorkItemListFilters, r: ServerRow): boolean {
    const among = (list: string | undefined, value: string | null) => !list || list.split(',').includes(value ?? 'none');
    return (
        among(filters.projectId, r.projectId) &&
        among(filters.stateId, r.stateId) &&
        among(filters.assigneeId, r.assigneeId) &&
        (!filters.labelId || filters.labelId.split(',').some((l) => r.labelIds.includes(l))) &&
        (!filters.q || r.textMatches)
    );
}

function refetch(population: readonly ServerRow[], filters: WorkItemListFilters): string[] {
    return population
        .filter((r) => serverHolds(filters, r))
        .sort((a, b) => compareRows(filters.order, a, b))
        .map((r) => r.id);
}

const strip = ({ textMatches: _t, ...r }: ServerRow): WorkItemRow => {
    void _t;
    return r;
};

/** A loaded list of `pageSizes` pages from the server's answer. */
function loaded(population: readonly ServerRow[], filters: WorkItemListFilters, loadedCount: number): WorkItemPage[] {
    const all = refetch(population, filters);
    const byId = new Map(population.map((r) => [r.id, strip(r)]));
    const shown = all.slice(0, loadedCount).map((id) => byId.get(id)!);
    const more = loadedCount < all.length;
    if (shown.length <= 2) return [page(shown, more)];
    return [page(shown.slice(0, 2), true), page(shown.slice(2), more)];
}

// ─── Generators ──────────────────────────────────────────────────────

const arbFields = fc.record({
    projectId: fc.constantFrom('p1', 'p2'),
    stateId: fc.constantFrom('todo', 'doing', 'done'),
    assigneeId: fc.constantFrom<string | null>('u1', 'u2', null),
    labelIds: fc.subarray(['l1', 'l2']),
    sortKey: fc.constantFrom('a', 'c', 'e', 'g', 'i', 'k'),
    updatedAt: fc.constantFrom('2026-11-01T00:00:00.000Z', '2026-11-02T00:00:00.000Z', '2026-11-03T00:00:00.000Z'),
    textMatches: fc.boolean(),
});

const arbPopulation = fc.array(arbFields, { minLength: 0, maxLength: 9 }).map((list) =>
    list.map((f, i): ServerRow => ({ ...row(`i${i}`, f), version: 3, textMatches: f.textMatches })),
);

const arbFilters: fc.Arbitrary<WorkItemListFilters> = fc
    .record({
        projectId: fc.constantFrom(undefined, 'p1', 'p1,p2'),
        stateId: fc.constantFrom(undefined, 'todo', 'todo,doing'),
        assigneeId: fc.constantFrom(undefined, 'u1', 'none'),
        labelId: fc.constantFrom(undefined, 'l1'),
        q: fc.constantFrom(undefined, 'text'),
        order: fc.constantFrom<WorkItemListFilters['order']>(undefined, 'manual', 'updated', 'priority', 'dueDate'),
    })
    .map((f) => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) as WorkItemListFilters);

type Fields = typeof arbFields extends fc.Arbitrary<infer T> ? T : never;
type Change = { kind: 'edit'; index: number; fields: Fields } | { kind: 'gone'; index: number } | { kind: 'new'; fields: Fields };

const arbChange: fc.Arbitrary<Change> = fc.oneof(
    fc.record({ kind: fc.constant('edit' as const), index: fc.nat(), fields: arbFields }),
    fc.record({ kind: fc.constant('gone' as const), index: fc.nat() }),
    fc.record({ kind: fc.constant('new' as const), fields: arbFields }),
);

/** The population after the change, and what the rows read answers for it. */
function apply(population: ServerRow[], change: Change): { after: ServerRow[]; answer: RowChange; id: string } | null {
    if (change.kind === 'new') {
        const created: ServerRow = { ...row('new', change.fields), version: 1, textMatches: change.fields.textMatches };
        return { after: [...population, created], answer: { access: 'read', row: strip(created) }, id: 'new' };
    }
    if (population.length === 0) return null;
    const index = change.index % population.length;
    const target = population[index]!;
    if (change.kind === 'gone') return { after: population.filter((_, i) => i !== index), answer: { access: 'none', id: target.id }, id: target.id };
    const edited: ServerRow = { ...target, ...change.fields, id: target.id, key: target.key, version: target.version + 1, textMatches: change.fields.textMatches };
    return { after: population.map((r, i) => (i === index ? edited : r)), answer: { access: 'read', row: strip(edited) }, id: target.id };
}

describe('planListChange: what a refetch would show', () => {
    it('places, takes out, asks or re-reads, and what it places is the refetch\'s loaded prefix', () => {
        fc.assert(
            fc.property(arbPopulation, arbFilters, arbChange, fc.nat({ max: 10 }), (population, filters, change, loadedCount) => {
                const applied = apply(population, change);
                if (!applied) return;
                const pages = loaded(population, filters, loadedCount);
                const expected = refetch(applied.after, filters);
                let plan = planListChange(pages, filters, applied.answer);
                if (plan.kind === 'ask') {
                    // The list route answers with the list's own filters and the id.
                    const target = applied.after.find((r) => r.id === applied.id);
                    plan = planListChange(pages, filters, applied.answer, target && serverHolds(filters, target) ? 'yes' : 'no');
                    expect(plan.kind).not.toBe('ask');
                }
                if (plan.kind === 'revalidate') {
                    // Only a row the list did not hold, in an order the client cannot compare.
                    expect(clientOrdered(filters)).toBe(false);
                    expect(ids(pages)).not.toContain(applied.id);
                    return;
                }
                const placed = plan.kind === 'data' ? ids(plan.data) : ids(pages);
                if (clientOrdered(filters)) {
                    expect(placed).toEqual(expected.slice(0, placed.length));
                } else {
                    // Kept where it was until the next read settles its place:
                    // every row shown is one the refetch holds, and the rest are unchanged.
                    for (const id of placed) expect(expected).toContain(id);
                    expect(placed.filter((id) => id !== applied.id)).toEqual(ids(pages).filter((id) => id !== applied.id));
                }
            }),
            { numRuns: 1500 },
        );
    });

    it('a fully loaded list in the client\'s order equals the refetch exactly', () => {
        fc.assert(
            fc.property(arbPopulation, arbFilters, arbChange, (population, filters, change) => {
                fc.pre(clientOrdered(filters));
                const applied = apply(population, change);
                if (!applied) return;
                const pages = loaded(population, filters, 100);
                const target = applied.after.find((r) => r.id === applied.id);
                let plan = planListChange(pages, filters, applied.answer);
                if (plan.kind === 'ask') plan = planListChange(pages, filters, applied.answer, target && serverHolds(filters, target) ? 'yes' : 'no');
                const placed = plan.kind === 'data' ? ids(plan.data) : ids(pages);
                expect(placed).toEqual(refetch(applied.after, filters));
            }),
            { numRuns: 1000 },
        );
    });
});

describe('planListChange: the rules by name', () => {
    const list = [page([row('a', { sortKey: 'a', version: 2 }), row('c', { sortKey: 'c', version: 2 })])];

    it('drops an echo: what is held is as new as the answer', () => {
        expect(planListChange(list, {}, { access: 'read', row: row('a', { sortKey: 'z', version: 2 }) })).toEqual({ kind: 'skip' });
        expect(planListChange(list, {}, { access: 'read', row: row('a', { sortKey: 'z', version: 1 }) })).toEqual({ kind: 'skip' });
    });

    it('places a change without a version when forced (an order or a label)', () => {
        const plan = planListChange(list, {}, { access: 'read', row: row('a', { sortKey: 'z', version: 2 }), force: true });
        expect(plan.kind === 'data' && ids(plan.data)).toEqual(['c', 'a']);
    });

    it('takes out what the reader may no longer see', () => {
        const plan = planListChange(list, {}, { access: 'none', id: 'c' });
        expect(plan.kind === 'data' && ids(plan.data)).toEqual(['a']);
        expect(planListChange(list, {}, { access: 'none', id: 'zz' })).toEqual({ kind: 'skip' });
    });

    it('asks when only the server can tell, and the answer wins over the client\'s rule', () => {
        const changed = row('b', { sortKey: 'b', version: 1 });
        expect(planListChange(list, { q: 'x' }, { access: 'read', row: changed })).toEqual({ kind: 'ask' });
        const yes = planListChange(list, { q: 'x' }, { access: 'read', row: changed }, 'yes');
        expect(yes.kind === 'data' && ids(yes.data)).toEqual(['a', 'b', 'c']);
        expect(planListChange(list, { q: 'x' }, { access: 'read', row: changed }, 'no')).toEqual({ kind: 'skip' });
    });

    it('re-reads a list that gains a row in an order it cannot compare', () => {
        expect(planListChange(list, { order: 'dueDate' }, { access: 'read', row: row('b', { version: 1 }) })).toEqual({ kind: 'revalidate' });
        expect(planListChange(list, { order: 'manual', dir: 'desc' }, { access: 'read', row: row('b', { version: 1 }) })).toEqual({ kind: 'revalidate' });
    });

    it('every change of a batch, with the asks and whether to re-read', () => {
        const out = planListChanges(list, { stateId: 'todo' }, [
            { access: 'read', row: row('a', { stateId: 'done', version: 3 }) },
            { access: 'read', row: row('b', { sortKey: 'b', version: 1 }) },
        ]);
        expect(ids(out.pages)).toEqual(['b', 'c']);
        expect(out).toMatchObject({ ask: [], revalidate: false });
    });
});

describe('the timeline and the calendar', () => {
    const timeline = { rows: [row('a', { version: 2, startDate: '2026-12-01', dueDate: '2026-12-03' })], relations: [], context: [] } as unknown as TimelineData;
    const calendar = { items: [{ ...row('a', { version: 2, dueDate: '2026-12-03' }) }] } as unknown as CalendarResponse;

    it('drops an echo and takes out what is gone', () => {
        expect(planTimelineChange(timeline, {}, { access: 'read', row: row('a', { version: 2 }) })).toEqual({ kind: 'skip' });
        expect(planTimelineChange(timeline, {}, { access: 'none', id: 'zz' })).toEqual({ kind: 'skip' });
        expect(planCalendarChange(calendar, {}, { access: 'read', row: row('a', { version: 1 }) })).toEqual({ kind: 'skip' });
    });

    it('a timeline gaining a row re-reads (it draws relations around its rows); an undecided one asks', () => {
        expect(planTimelineChange(timeline, {}, { access: 'read', row: row('b', { version: 1 }) })).toEqual({ kind: 'revalidate' });
        expect(planTimelineChange(timeline, { q: 'x' }, { access: 'read', row: row('b', { version: 1 }) })).toEqual({ kind: 'ask' });
        expect(planCalendarChange(calendar, { q: 'x' }, { access: 'read', row: row('b', { version: 1 }) })).toEqual({ kind: 'ask' });
    });

    it('collects the asks of a batch', () => {
        const out = planChanges(timeline, { q: 'x' }, [{ access: 'read', row: row('b', { version: 1 }) }], planTimelineChange);
        expect(out).toMatchObject({ ask: ['b'], revalidate: false });
    });
});

describe('mayHoldProject', () => {
    it('decides from the notice alone whether a list could hold the project', () => {
        expect(mayHoldProject({}, ['p1'])).toBe(true);
        expect(mayHoldProject({ projectId: 'p1,p2' }, ['p2'])).toBe(true);
        expect(mayHoldProject({ projectId: 'p1' }, ['p2'])).toBe(false);
        expect(mayHoldProject({ projectId: 'p1' }, ['p2', 'p1'])).toBe(true);
    });
});
