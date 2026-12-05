/**
 * What a canvas offers (sub-phase 4.2c, with work items; 4.2d, Tidy up and
 * export; decision 377;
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
 *   - `tidyUp` (4.2d, decision 381): "Tidy up", an edit of the canvas in the
 *     person's own session, so the connection's own `pages.edit` on a tree
 *     that is not archived.
 *   - `export` (4.2d, decision 384): PNG and SVG, made in the browser from
 *     what the reader already sees (`pages.view`), never audited.
 *
 * The first three need a reader of work items; the last two do not.
 *
 * Written fresh for Islestone.
 */
import type { RequestContext } from '../types';
import type { CanvasAffordances } from '@/lib/canvas/work-items';

import { mayEditPages, mayReadPages } from './page.policies';
import { mayCreateWorkItem, mayEditWorkItems, mayReadWorkItems } from './work-item.policies';
import { mayReadWorkConfig } from './work-config.policies';

export function canvasAffordances(ctx: RequestContext, opts: { archived?: boolean } = {}): CanvasAffordances {
    const reads = mayReadWorkItems(ctx) && mayReadWorkConfig(ctx);
    const writable = !opts.archived && mayEditPages(ctx);
    return {
        placeItems: reads && writable,
        createWorkItems: reads && writable && mayCreateWorkItem(ctx),
        addDependencies: reads && mayEditWorkItems(ctx),
        tidyUp: writable,
        export: mayReadPages(ctx),
    };
}
