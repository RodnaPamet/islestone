/**
 * What a canvas offers with work items (sub-phase 4.2c; decision 377;
 * `docs/porting/maps/4.2.md`, "Keys"): the predicates the usecases and
 * routes assert, combined for the canvas page, asked on the server and
 * handed to the editor (`canvasAffordances`), never a role or a key in a
 * component.
 *
 *   - `placeItems`: "Add work item", a pasted or dropped key or item URL.
 *     Placing an item shape is an edit of the canvas (the connection's own
 *     `pages.edit`, decided by the collaboration server); finding the item
 *     reads the palette's search (`projects.view`) and its card reads the
 *     refs (`work_items.view`).
 *   - `createWorkItems`: "Create work items" from shapes, the route's
 *     `work_items.create` with the usecase's `pages.edit` and `projects.view`,
 *     on a canvas whose project is not archived.
 *   - `addDependencies`: "Make it a dependency", the relation route's
 *     `work_items.edit`.
 *
 * Written fresh for Islestone.
 */
import type { RequestContext } from '../types';
import type { CanvasAffordances } from '@/lib/canvas/work-items';

import { mayEditPages } from './page.policies';
import { mayCreateWorkItem, mayEditWorkItems, mayReadWorkItems } from './work-item.policies';
import { mayReadWorkConfig } from './work-config.policies';

export function canvasAffordances(ctx: RequestContext, opts: { archived?: boolean } = {}): CanvasAffordances {
    const reads = mayReadWorkItems(ctx) && mayReadWorkConfig(ctx);
    const writable = !opts.archived && mayEditPages(ctx);
    return {
        placeItems: reads && writable,
        createWorkItems: reads && writable && mayCreateWorkItem(ctx),
        addDependencies: reads && mayEditWorkItems(ctx),
    };
}
