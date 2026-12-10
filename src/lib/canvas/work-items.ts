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

/** What a canvas offers its viewer (`canvasAffordances`, asked on the server): its work-item acts (4.2c), Tidy up and export (4.2d). */
export interface CanvasAffordances {
    /** "Add work item" and a pasted or dropped key or item URL. */
    placeItems: boolean;
    /** "Create work items" from selected shapes. */
    createWorkItems: boolean;
    /** "Make it a dependency" on a connector between two item shapes. */
    addDependencies: boolean;
    /** "Tidy up" (4.2d, decision 381): an edit of the canvas's layout. */
    tidyUp: boolean;
    /** PNG and SVG export (4.2d, decision 384). */
    export: boolean;
}

/** A pasted text that names an item: its key, or the id or key in an item page's URL. */
export type PastedItem = { kind: 'key'; key: string } | { kind: 'id'; id: string };

/** A key as text names one (decision 131): upper case, a prefix of two to ten, a number. */
const PASTED_KEY = /^[A-Z][A-Z0-9]{1,9}-\d{1,10}$/;
const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The item a pasted text names, or `null`: a key on its own (`ISL-123`, upper
 * case, as decision 131 links keys in text), or an Islestone item page's URL
 * on this origin in this workspace (`/t/<slug>/work-items/<key or id>`, any
 * query or fragment ignored). Whether the key's prefix is known, and the item
 * one the person may see, is the server's answer (`by-key`, the refs read),
 * never this function's.
 */
export function pastedItem(text: string, here: { origin: string; tenantSlug: string }): PastedItem | null {
    const trimmed = text.trim();
    if (trimmed.length === 0 || trimmed.length > 2_000) return null;
    if (PASTED_KEY.test(trimmed)) return { kind: 'key', key: trimmed };
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return null;
    }
    if (url.origin !== here.origin) return null;
    const parts = url.pathname.split('/');
    // ['', 't', slug, 'work-items', segment] and nothing after but an empty part.
    if (parts.length < 5 || parts.length > 6 || parts[0] !== '' || parts[1] !== 't' || parts[3] !== 'work-items') return null;
    if (parts.length === 6 && parts[5] !== '') return null;
    let slug: string;
    let segment: string;
    try {
        slug = decodeURIComponent(parts[2]!);
        segment = decodeURIComponent(parts[4]!);
    } catch {
        return null;
    }
    if (slug !== here.tenantSlug) return null;
    if (/^[A-Za-z][A-Za-z0-9]{1,9}-\d{1,10}$/.test(segment)) return { kind: 'key', key: segment.toUpperCase() };
    return ITEM_ID.test(segment) ? { kind: 'id', id: segment } : null;
}
