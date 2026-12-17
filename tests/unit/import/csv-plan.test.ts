/**
 * A CSV row's plan and the write order (sub-phase 5.5a; docs/imports.md;
 * owner decisions 726, 731 and 738; `src/app-layer/usecases/import/csv-plan.ts`).
 */
import fc from 'fast-check';

import { csvRowIdentity, IMPORT_MAX_DEPTH, orderCsvRows, parentNames, planCsvRow, type CsvPlanContext, type OrderInput } from '@/app-layer/usecases/import/csv-plan';
import { CsvMappingSchema, type CsvColumnMapping } from '@/lib/import/csv-mapping';
import { resolveFieldSet } from '@/lib/work-items/field-sets';

import { assertFuzz, fuzzTimeout } from '../../helpers/fuzz';

const HEADERS = ['Issue id', 'Issue key', 'Summary', 'Status', 'Priority', 'Assignee', 'Due date', 'Start date', 'Story points', 'Comment', 'Labels', 'Parent'] as const;
const COLUMNS: CsvColumnMapping[] = [
    { target: 'sourceId' },
    { target: 'sourceKey' },
    { target: 'title' },
    { target: 'status' },
    { target: 'priority' },
    { target: 'assignee' },
    { target: 'dueDate' },
    { target: 'startDate' },
    { target: 'estimate' },
    { target: 'comment' },
    { target: 'labels' },
    { target: 'parent' },
];
const mapping = CsvMappingSchema.parse({
    version: 1,
    target: { kind: 'new', teamId: 'team1', name: 'Imported', keyPrefix: 'ABC' },
    columns: COLUMNS,
    statuses: { done: 'sDone' },
    defaultTypeId: 'type1',
});

function ctx(over: Partial<CsvPlanContext> = {}): CsvPlanContext {
    return {
        states: new Map([
            ['sTodo', { category: 'UNSTARTED' }],
            ['sDone', { category: 'DONE' }],
        ]),
        defaultStateId: 'sTodo',
        typeIds: new Set(['type1']),
        estimateUnit: 'POINTS',
        people: new Map([['ana@example.com', 'user-ana']]),
        customFields: new Map(),
        fieldSets: new Map(),
        ...over,
    };
}

function row(cells: Partial<Record<(typeof HEADERS)[number], string>>): string[] {
    return HEADERS.map((h) => cells[h] ?? '');
}

describe('planCsvRow', () => {
    it('plans a row: its status by the mapping, its person by the decision, its dates and estimate', () => {
        const plan = planCsvRow(
            row({ Summary: '  Fix   the  pump ', Status: 'Done', Priority: 'High', Assignee: 'Ana@Example.com', 'Due date': '2025-03-10', 'Start date': '04/Mar/25', 'Story points': '3', Labels: 'pump, Pump, site', Comment: '2025-03-04;Ana@Example.com;Looked at it' }),
            HEADERS.length,
            mapping,
            ctx(),
            'id:1',
        );
        expect(plan.ok).toBe(true);
        if (!plan.ok) return;
        expect(plan.item).toMatchObject({
            title: 'Fix the pump',
            stateId: 'sDone',
            category: 'DONE',
            priority: 'HIGH',
            assigneeId: 'user-ana',
            startDate: '2025-03-04',
            dueDate: '2025-03-10',
            estimate: 3,
            labels: ['pump', 'site'],
        });
        expect(plan.item.comments).toEqual([expect.objectContaining({ text: 'Looked at it', authorUserId: 'user-ana', authorName: 'Ana@Example.com' })]);
        expect(plan.item.comments[0]!.sourceEntityId.startsWith('id:1#')).toBe(true);
    });

    it('takes the default state for an unmapped status and Nobody for a person decided so', () => {
        const plan = planCsvRow(row({ Summary: 'x', Status: 'Weird', Assignee: 'bob' }), HEADERS.length, mapping, ctx({ people: new Map([['bob', null]]) }), 'id:2');
        expect(plan.ok && plan.item).toMatchObject({ stateId: 'sTodo', assigneeId: null });
    });

    it.each([
        ['TITLE_MISSING', row({ Summary: '   ' })],
        ['TITLE_TOO_LONG', row({ Summary: 'x'.repeat(501) })],
        ['DATE_INVALID', row({ Summary: 'x', 'Due date': '2025-02-30' })],
        ['START_AFTER_DUE', row({ Summary: 'x', 'Start date': '2025-03-10', 'Due date': '2025-03-01' })],
        ['ESTIMATE_INVALID', row({ Summary: 'x', 'Story points': 'lots' })],
        ['IMPORT_CSV_ROW_TOO_WIDE', [...row({ Summary: 'x' }), 'extra']],
    ])('refuses %s', (code, cells) => {
        expect(planCsvRow(cells, HEADERS.length, mapping, ctx(), 'id:3')).toEqual({ ok: false, code });
    });

    it('refuses a row whose default state or type is gone (VALUE_INVALID)', () => {
        expect(planCsvRow(row({ Summary: 'x' }), HEADERS.length, mapping, ctx({ defaultStateId: null }), 'r')).toEqual({ ok: false, code: 'VALUE_INVALID' });
        expect(planCsvRow(row({ Summary: 'x' }), HEADERS.length, mapping, ctx({ typeIds: new Set() }), 'r')).toEqual({ ok: false, code: 'VALUE_INVALID' });
    });

    it('does not import an estimate for a team that does not estimate', () => {
        const plan = planCsvRow(row({ Summary: 'x', 'Story points': 'lots' }), HEADERS.length, mapping, ctx({ estimateUnit: null }), 'r');
        expect(plan.ok && plan.item.estimate).toBeNull();
    });

    it('refuses an open item missing a required field unless the mapping gives a default (decision 738), and never a closed one', () => {
        const required = resolveFieldSet([{ typeId: 'type1', projectId: null, builtInField: 'dueDate', customFieldId: null, requirement: 'REQUIRED' }], 'type1');
        const fieldSets = new Map([['type1', { set: required, names: new Map<string, string>() }]]);
        expect(planCsvRow(row({ Summary: 'x' }), HEADERS.length, mapping, ctx({ fieldSets }), 'r')).toEqual({ ok: false, code: 'FIELD_SET_UNMET' });
        expect(planCsvRow(row({ Summary: 'x', Status: 'done' }), HEADERS.length, mapping, ctx({ fieldSets }), 'r').ok).toBe(true);
        const withDefault = { ...mapping, defaults: { dueDate: '2025-06-30' } };
        const plan = planCsvRow(row({ Summary: 'x' }), HEADERS.length, withDefault, ctx({ fieldSets }), 'r');
        expect(plan.ok && plan.item.dueDate).toBe('2025-06-30');
    });

    it('hashes only the fields an import again compares', () => {
        const a = planCsvRow(row({ Summary: 'x', Labels: 'a' }), HEADERS.length, mapping, ctx(), 'r');
        const b = planCsvRow(row({ Summary: 'x', Labels: 'b' }), HEADERS.length, mapping, ctx(), 'r');
        const c = planCsvRow(row({ Summary: 'y', Labels: 'a' }), HEADERS.length, mapping, ctx(), 'r');
        expect(a.ok && b.ok && a.item.contentHash === b.item.contentHash).toBe(true);
        expect(a.ok && c.ok && a.item.contentHash !== c.item.contentHash).toBe(true);
    });
});

describe('csvRowIdentity', () => {
    it('is the id column, else the key, else the mapped cells', () => {
        expect(csvRowIdentity(row({ 'Issue id': '10001', 'Issue key': 'abc-7', Summary: 'x' }), mapping)).toMatchObject({ sourceEntityId: 'id:10001', sourceKey: 'ABC-7', keyNumber: 7, names: ['id:10001', 'key:ABC-7'] });
        expect(csvRowIdentity(row({ 'Issue key': 'ABC-7', Summary: 'x' }), mapping).sourceEntityId).toBe('key:ABC-7');
        const a = csvRowIdentity(row({ Summary: ' Same  row ' }), mapping);
        const b = csvRowIdentity(row({ Summary: 'same row' }), mapping);
        expect(a.sourceEntityId).toMatch(/^row:[0-9a-f]{64}$/);
        expect(a.sourceEntityId).toBe(b.sourceEntityId);
    });

    it('names a parent by its key or its id', () => {
        expect(parentNames('ABC-1')).toEqual(['key:ABC-1', 'id:ABC-1']);
        expect(parentNames('10001')).toEqual(['id:10001']);
    });
});

function input(id: string, parentRef: string | null = null, over: Partial<OrderInput> = {}): OrderInput {
    return { sourceEntityId: `id:${id}`, names: [`id:${id}`], parentRef, refused: false, ...over };
}

describe('orderCsvRows', () => {
    it('writes parents first, then by source key number, then file order', () => {
        const rows = [input('c', 'a', { keyNumber: 1 }), input('a', null, { keyNumber: 3 }), input('b', null, { keyNumber: 2 }), input('d')];
        const r = orderCsvRows(rows);
        expect(r.order).toEqual([2, 1, 0, 3]);
        expect(r.parentOf).toEqual([1, null, null, null]);
    });

    it('notes a parent not found, refused, in a loop or too deep, and still writes every row', () => {
        const chain = Array.from({ length: IMPORT_MAX_DEPTH + 2 }, (_, i) => input(`n${i}`, i === 0 ? null : `n${i - 1}`));
        const rows = [input('x', 'missing'), input('r', null, { refused: true }), input('y', 'r'), input('p', 'q'), input('q', 'p'), input('x', null), ...chain];
        const r = orderCsvRows(rows);
        expect(r.notes.slice(0, 5)).toEqual(['PARENT_NOT_FOUND', null, 'PARENT_REFUSED', null, 'PARENT_CYCLE']);
        expect(r.duplicate[5]).toBe(true);
        expect(r.notes[6 + IMPORT_MAX_DEPTH + 1]).toBe('PARENT_TOO_DEEP');
        expect([...r.order].sort((a, b) => a - b)).toEqual(rows.map((_, i) => i));
    });

    it('orders any forest: a permutation, parents before children, no nesting past the limit, ready rows by key number', () => {
        const arb = fc.integer({ min: 1, max: 40 }).chain((n) =>
            fc.tuple(
                fc.array(fc.option(fc.nat({ max: n + 2 }), { nil: null }), { minLength: n, maxLength: n }),
                fc.array(fc.option(fc.nat({ max: 50 }), { nil: null }), { minLength: n, maxLength: n }),
                fc.array(fc.boolean(), { minLength: n, maxLength: n }),
            ),
        );
        assertFuzz(
            fc.property(arb, ([parents, keys, refused]) => {
                const rows = parents.map((p, i) => input(String(i), p === null ? null : String(p), { keyNumber: keys[i], refused: refused[i]! && i % 3 === 0 }));
                const { order, parentOf } = orderCsvRows(rows);
                expect([...order].sort((a, b) => a - b)).toEqual(rows.map((_, i) => i));
                const at = new Map(order.map((i, k) => [i, k]));
                for (let i = 0; i < rows.length; i++) {
                    const p = parentOf[i];
                    if (p === null || p === undefined) continue;
                    expect(at.get(p)!).toBeLessThan(at.get(i)!);
                    expect(rows[p]!.refused).toBe(false);
                    let depth = 0;
                    for (let c: number | null | undefined = i; c !== null && c !== undefined; c = parentOf[c]) depth++;
                    expect(depth - 1).toBeLessThanOrEqual(IMPORT_MAX_DEPTH);
                }
                // Among the top-level rows, those with a key number come in its order.
                const tops = order.filter((i) => parentOf[i] === null && rows[i]!.keyNumber !== null && rows[i]!.keyNumber !== undefined).map((i) => rows[i]!.keyNumber!);
                expect(tops).toEqual([...tops].sort((a, b) => a - b));
            }),
        );
    }, fuzzTimeout(2));
});
