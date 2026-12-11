/**
 * A headless tldraw store for the canvas binding's tests (sub-phase 4.2b;
 * `docs/porting/maps/4.2.md`, "Concurrent saves"): `@tldraw/store` over
 * tldraw 3.15.6's own default shape and binding schemas (`@tldraw/tlschema`)
 * and the shapes the editor registers beside them: the work item shape
 * (4.2c), the electrical symbol, the conductor and its terminal binding
 * (4.6a, the spec's generated tldraw validators) and the title block (4.6d),
 * no editor and no DOM, so the binding is driven exactly as the editor's
 * store drives it. A `put` outside `mergeRemoteChanges` is the person's own
 * change (`source: 'user'`).
 */
import { Store } from '@tldraw/store';
import { createTLSchema, defaultBindingSchemas, defaultShapeSchemas } from '@tldraw/tlschema';

import { WORK_ITEM_SHAPE_PROPS, WORK_ITEM_SHAPE_TYPE } from '@/lib/canvas/schema';
import {
    CONDUCTOR_SHAPE_PROPS,
    CONDUCTOR_SHAPE_TYPE,
    ELECTRICAL_SHAPE_PROPS,
    ELECTRICAL_SHAPE_TYPE,
    TITLE_BLOCK_SHAPE_PROPS,
    TITLE_BLOCK_SHAPE_TYPE,
    TERMINAL_BINDING_PROPS,
    TERMINAL_BINDING_TYPE,
} from '@/lib/electrical/spec';
import { ARRAY_LAYOUT_SHAPE_PROPS, ARRAY_LAYOUT_SHAPE_TYPE } from '@/lib/electrical/array-layout-spec';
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
    // The editor registers the work item shape (4.2c) and the electrical ones (4.6a) beside tldraw's own, as here.
    const schema = createTLSchema({
        shapes: {
            ...defaultShapeSchemas,
            [WORK_ITEM_SHAPE_TYPE]: { props: WORK_ITEM_SHAPE_PROPS },
            [ELECTRICAL_SHAPE_TYPE]: { props: ELECTRICAL_SHAPE_PROPS as never },
            [CONDUCTOR_SHAPE_TYPE]: { props: CONDUCTOR_SHAPE_PROPS as never },
            [TITLE_BLOCK_SHAPE_TYPE]: { props: TITLE_BLOCK_SHAPE_PROPS as never },
            [ARRAY_LAYOUT_SHAPE_TYPE]: { props: ARRAY_LAYOUT_SHAPE_PROPS as never },
        },
        bindings: { ...defaultBindingSchemas, [TERMINAL_BINDING_TYPE]: { props: TERMINAL_BINDING_PROPS as never } },
    });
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
