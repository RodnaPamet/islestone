/**
 * Work items on a canvas (sub-phase 4.2c; `docs/canvas.md`, "Work items on
 * the canvas"; decisions 392 to 394): the client-safe limits and the pure
 * planning the editor, the dialog and the server share. No tldraw code, no
 * database: the editor's seam (`CanvasEditor.tsx`) turns these plans into
 * store changes, and the tests run them over plain records.
 *
 * Written fresh for Islestone.
 */
import { CANVAS_LIMITS, WORK_ITEM_SHAPE_SIZE, WORK_ITEM_SHAPE_TYPE } from './schema';

/** A row's title, as the dialog proposes it and the route takes it (decision 393: "trimmed to 200"). */
export const CANVAS_ITEM_TITLE_MAX = 200;

/** Most shapes one "Create work items" turns into items (`BULK_MAX`, decision 393). */
export const CANVAS_CREATE_ITEMS_MAX = 100;

/** The shape kinds "Create work items" reads a title from (decision 393: stickies, text and geo shapes). */
export const CANVAS_CONVERTIBLE_SHAPE_TYPES = ['note', 'text', 'geo'] as const;
export type CanvasConvertibleShapeType = (typeof CANVAS_CONVERTIBLE_SHAPE_TYPES)[number];

export function isConvertibleShapeType(type: string): type is CanvasConvertibleShapeType {
    return (CANVAS_CONVERTIBLE_SHAPE_TYPES as readonly string[]).includes(type);
}

/**
 * A proposed title from a shape's plain text: its lines joined by a space,
 * runs of white space made one, trimmed, then cut to `CANVAS_ITEM_TITLE_MAX`
 * characters (whole code points, never half a pair).
 */
export function proposedTitle(text: string): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    const chars = Array.from(flat);
    return chars.length > CANVAS_ITEM_TITLE_MAX ? chars.slice(0, CANVAS_ITEM_TITLE_MAX).join('').trimEnd() : flat;
}

/** How many more item shapes a canvas holding `current` may take (decision 389). */
export function itemShapeRoom(current: number): number {
    return Math.max(0, CANVAS_LIMITS.workItemShapes - current);
}

/** Where `count` new item shapes go around a point (the viewport's centre): a grid, left to right. */
export function gridPlacement(center: { x: number; y: number }, count: number, gap = 24): Array<{ x: number; y: number }> {
    if (count <= 0) return [];
    const columns = Math.min(count, Math.max(1, Math.ceil(Math.sqrt(count))));
    const rows = Math.ceil(count / columns);
    const width = columns * WORK_ITEM_SHAPE_SIZE.w + (columns - 1) * gap;
    const height = rows * WORK_ITEM_SHAPE_SIZE.h + (rows - 1) * gap;
    const left = center.x - width / 2;
    const top = center.y - height / 2;
    return Array.from({ length: count }, (_, i) => ({
        x: Math.round(left + (i % columns) * (WORK_ITEM_SHAPE_SIZE.w + gap)),
        y: Math.round(top + Math.floor(i / columns) * (WORK_ITEM_SHAPE_SIZE.h + gap)),
    }));
}

/** The shape of a record the conversion reads and writes: tldraw's, narrowed to what it needs. */
export interface ConvertibleShape {
    id: string;
    type: string;
    x: number;
    y: number;
    rotation: number;
    index: string;
    parentId: string;
    isLocked: boolean;
    opacity: number;
    props: Record<string, unknown>;
    meta: Record<string, unknown>;
}

export interface ConvertibleBinding {
    id: string;
    type: string;
    fromId: string;
    toId: string;
    props: Record<string, unknown>;
    meta: Record<string, unknown>;
}

export interface ConversionPlan {
    /** The new item shapes, at each old shape's place and size. */
    create: ConvertibleShape[];
    /** The old shapes' ids, removed after the new ones are made. */
    remove: string[];
    /** Each arrow binding to an old shape, pointed at its new one (decision 393: "keeping its connectors"). */
    rebind: ConvertibleBinding[];
}

/**
 * Turn shapes into item shapes (decision 393): each pair names an old
 * shape and the item made from it. The new shape takes the old one's place,
 * size, parent, order and rotation, under a fresh id (`newId`), and every
 * binding that ended on the old shape is moved to the new one. A pair whose
 * shape is gone (deleted while the dialog was open) is skipped: its item
 * stays unplaced, for "Place them".
 */
export function planConversion(
    pairs: ReadonlyArray<{ shapeId: string; workItemId: string }>,
    shapes: ReadonlyMap<string, ConvertibleShape>,
    bindings: readonly ConvertibleBinding[],
    newId: () => string,
): ConversionPlan & { skipped: string[] } {
    const create: ConvertibleShape[] = [];
    const remove: string[] = [];
    const skipped: string[] = [];
    const renamed = new Map<string, string>();
    for (const pair of pairs) {
        const old = shapes.get(pair.shapeId);
        if (!old) {
            skipped.push(pair.workItemId);
            continue;
        }
        const id = newId();
        const w = typeof old.props.w === 'number' && old.props.w > 0 ? old.props.w : WORK_ITEM_SHAPE_SIZE.w;
        const h = typeof old.props.h === 'number' && old.props.h > 0 ? old.props.h : WORK_ITEM_SHAPE_SIZE.h;
        create.push({
            id,
            type: WORK_ITEM_SHAPE_TYPE,
            x: old.x,
            y: old.y,
            rotation: old.rotation,
            index: old.index,
            parentId: old.parentId,
            isLocked: false,
            opacity: old.opacity,
            props: { workItemId: pair.workItemId, w, h },
            meta: {},
        });
        remove.push(old.id);
        renamed.set(old.id, id);
    }
    const rebind = bindings
        .filter((b) => b.type === 'arrow' && renamed.has(b.toId))
        .map((b) => ({ ...b, toId: renamed.get(b.toId)! }));
    return { create, remove, rebind, skipped };
}

/** The two items a connector joins, when both its ends are item shapes (decision 394), else `null`. */
export function connectorItems(
    arrowId: string,
    bindings: readonly ConvertibleBinding[],
    shapes: ReadonlyMap<string, { type: string; props: Record<string, unknown> }>,
): { fromItemId: string; toItemId: string } | null {
    const ends = bindings.filter((b) => b.type === 'arrow' && b.fromId === arrowId);
    const start = ends.find((b) => b.props.terminal === 'start');
    const end = ends.find((b) => b.props.terminal === 'end');
    if (!start || !end) return null;
    const itemOf = (shapeId: string) => {
        const s = shapes.get(shapeId);
        return s && s.type === WORK_ITEM_SHAPE_TYPE && typeof s.props.workItemId === 'string' ? s.props.workItemId : null;
    };
    const fromItemId = itemOf(start.toId);
    const toItemId = itemOf(end.toId);
    if (!fromItemId || !toItemId || fromItemId === toItemId) return null;
    return { fromItemId, toItemId };
}
