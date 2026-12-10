/**
 * A headless tldraw store for the canvas binding's tests (sub-phase 4.2b;
 * `docs/porting/maps/4.2.md`, "Concurrent saves"): `@tldraw/store` over
 * tldraw 3.15.6's own default shape and binding schemas (`@tldraw/tlschema`)
 * and the work item shape the editor registers (4.2c),
 * no editor and no DOM, so the binding is driven exactly as the editor's
 * store drives it. A `put` outside `mergeRemoteChanges` is the person's own
 * change (`source: 'user'`).
 */
import { Store } from '@tldraw/store';
import { createTLSchema, defaultBindingSchemas, defaultShapeSchemas } from '@tldraw/tlschema';

import { WORK_ITEM_SHAPE_PROPS, WORK_ITEM_SHAPE_TYPE } from '@/lib/canvas/schema';
import type { CanvasRecordLike, CanvasStoreLike } from '@/lib/canvas/yjs-binding';

export type HeadlessCanvasStore = CanvasStoreLike & {
    /** Every shape and binding, sorted by id, as plain JSON with sorted keys (the convergence tests compare these). */
    drawing(): CanvasRecordLike[];
};

/** The same value with every object's keys in order, so two equal records stringify alike. */
function sortKeys(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]));
    }
    return value;
}

export function headlessCanvasStore(): HeadlessCanvasStore {
    // The editor registers the work item shape (4.2c) beside tldraw's own, as here.
    const schema = createTLSchema({ shapes: { ...defaultShapeSchemas, [WORK_ITEM_SHAPE_TYPE]: { props: WORK_ITEM_SHAPE_PROPS } }, bindings: defaultBindingSchemas });
    const store = new Store({ schema, props: { defaultName: '', assets: {} as never, onMount() {} } });
    (store as unknown as { ensureStoreIsUsable(): void }).ensureStoreIsUsable();
    const like = store as unknown as HeadlessCanvasStore;
    like.drawing = () =>
        store
            .allRecords()
            .filter((r) => r.typeName === 'shape' || r.typeName === 'binding')
            .map((r) => sortKeys(JSON.parse(JSON.stringify(r))) as CanvasRecordLike)
            .sort((a, b) => (a.id < b.id ? -1 : 1));
    return like;
}
