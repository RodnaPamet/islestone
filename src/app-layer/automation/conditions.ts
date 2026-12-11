/**
 * Conditions over the item as it is now (sub-phase 5.1a; docs/porting/maps/5.1.md,
 * "Conditions and the filter DSL"; owner decision 619).
 *
 * A rule's conditions are written in the list's own filter grammar: a saved
 * view's filter state (`SavedViewFiltersSchema`: a built-in facet or
 * `cf.<fieldId>`, each with its values). They are evaluated by the list's own
 * read (`listWorkItems`, through `resolveListFiltersInTx`) with the item's
 * id, so the list, saved views and rules share one parser, one set of
 * operators and no second filter path. An event with no item has no item
 * conditions.
 *
 * Written fresh for Islestone.
 */
import type { ListWorkItemsQuery } from '../usecases/work-item';
import { listWorkItems } from '../usecases/work-item';
import type { RequestContext } from '../types';

/** The list query a rule's conditions are (one built-in key a comma-joined value; one field condition its first value). */
export function conditionsToListQuery(filters: Readonly<Record<string, readonly string[]>>): ListWorkItemsQuery {
    const query: Record<string, unknown> = {};
    const customFields: Record<string, string> = {};
    for (const [key, values] of Object.entries(filters)) {
        if (values.length === 0) continue;
        if (key.startsWith('cf.')) {
            customFields[key.slice(3)] = values[0]!;
            continue;
        }
        query[key] = key === 'due' ? values[0] : values.join(',');
    }
    if (Object.keys(customFields).length > 0) query.customFields = customFields;
    return query as ListWorkItemsQuery;
}

/** Is a rule's conditions object empty (no condition at all)? */
export function hasConditions(filters: Readonly<Record<string, readonly string[]>> | null | undefined): boolean {
    return !!filters && Object.values(filters).some((v) => v.length > 0);
}

/**
 * Does the item pass the conditions now? An empty value set matches nothing
 * (Paca's rule): a condition with no values is skipped above, so only named
 * values are tested. The archived projects' items count (the rule's own
 * scope refuses them before this).
 */
export async function itemMeetsConditions(ctx: RequestContext, itemId: string, filters: Readonly<Record<string, readonly string[]>>): Promise<boolean> {
    const query: ListWorkItemsQuery = { ...conditionsToListQuery(filters), ids: itemId, limit: 1, includeArchived: true };
    const page = await listWorkItems(ctx, query);
    return page.items.some((i) => i.id === itemId);
}
