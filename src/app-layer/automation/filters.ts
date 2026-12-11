/**
 * Trigger filter evaluation (sub-phase 5.1a; docs/porting/maps/5.1.md,
 * "Conditions and the filter DSL").
 *
 * `AutomationRule.triggerFilterJson` is a recursive group over the event's
 * own `data`: `{ logic: 'AND' | 'OR', conditions: [...] }` with the operators
 * `eq`, `neq`, `in`, `not_in`, `gt`, `lt` and `contains`. The payload holds
 * ids and enums only (the map's rule 6), so a filter can test nothing else;
 * a test of the item's own fields is a condition (decision 619,
 * `conditions.ts`).
 *
 *   - No filter matches every event of the rule's trigger.
 *   - Unknown fields fail closed: a condition on a field the payload does not
 *     carry never matches (and the save refuses it, `event-fields.ts`).
 *   - An empty value set matches nothing (Paca's rule, `docs/porting/oss/paca.md`).
 *   - An empty group matches.
 *   - `contains` on a list (a labels change's `added`) asks whether the list
 *     holds the value.
 *
 * Copied from inflect-compliance `src/app-layer/automation/filters.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1): the legacy flat map
 * dropped (Islestone has no legacy rows), `contains` made list-aware, the
 * types moved here.
 */

export const FILTER_OPERATORS = ['eq', 'neq', 'in', 'not_in', 'gt', 'lt', 'contains'] as const;
export type FilterOperator = (typeof FILTER_OPERATORS)[number];

export interface FilterCondition {
    field: string;
    operator: FilterOperator;
    value: string | number | boolean | string[];
}

export interface FilterGroup {
    logic: 'AND' | 'OR';
    conditions: Array<FilterCondition | FilterGroup>;
}

export function isFilterGroup(f: unknown): f is FilterGroup {
    return !!f && typeof f === 'object' && 'logic' in f && 'conditions' in f && Array.isArray((f as FilterGroup).conditions);
}

/**
 * Equality with the coercion `gt` and `lt` apply, keyed on the payload
 * value's own type: a value stored as a string ("5", "true") still matches a
 * typed payload value.
 */
function looseEquals(actual: unknown, value: unknown): boolean {
    if (actual === value) return true;
    if (typeof actual === 'number' && (typeof value === 'string' || typeof value === 'number')) {
        const n = Number(value);
        return !Number.isNaN(n) && actual === n;
    }
    if (typeof actual === 'boolean') {
        if (typeof value === 'boolean') return actual === value;
        return (value === 'true' && actual) || (value === 'false' && !actual);
    }
    return false;
}

function evalCondition(cond: FilterCondition, data: Record<string, unknown>): boolean {
    const actual = data[cond.field];
    if (actual === undefined) return false;
    const { operator, value } = cond;
    switch (operator) {
        case 'eq':
            return looseEquals(actual, value);
        case 'neq':
            return !looseEquals(actual, value);
        case 'in':
            return Array.isArray(value) && value.length > 0 && value.includes(String(actual));
        case 'not_in':
            return Array.isArray(value) && value.length > 0 && !value.includes(String(actual));
        case 'gt':
            return typeof actual === 'number' && actual > Number(value);
        case 'lt':
            return typeof actual === 'number' && actual < Number(value);
        case 'contains':
            if (Array.isArray(actual)) return actual.some((a) => looseEquals(a, value));
            return typeof actual === 'string' && actual.includes(String(value));
        default:
            return false;
    }
}

function evalGroup(group: FilterGroup, data: Record<string, unknown>): boolean {
    if (group.conditions.length === 0) return true;
    const results = group.conditions.map((c) => (isFilterGroup(c) ? evalGroup(c, data) : evalCondition(c, data)));
    return group.logic === 'OR' ? results.some(Boolean) : results.every(Boolean);
}

/** Does an event's payload pass a rule's trigger filter? */
export function matchesFilter(data: unknown, filter: unknown): boolean {
    if (filter === null || filter === undefined) return true;
    if (!isFilterGroup(filter)) return false;
    return evalGroup(filter, (data ?? {}) as Record<string, unknown>);
}

/** Every field a filter names, for the save's check (`event-fields.ts`). */
export function fieldsOfFilter(filter: FilterGroup): string[] {
    const out: string[] = [];
    for (const c of filter.conditions) {
        if (isFilterGroup(c)) out.push(...fieldsOfFilter(c));
        else out.push(c.field);
    }
    return out;
}
