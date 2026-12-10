/**
 * The canvas diff: what changed between two versions of a canvas (sub-phase
 * 4.2d; `docs/canvas.md`, "Versions"; ADR 0016 §5; owner decision 395).
 *
 * Inputs: two record sets (a version's validated records, as the versions
 * read answers them). Output: each shape's and each binding's class, keyed by
 * record id (tldraw's ids persist across versions), and a summary:
 *
 *   - `added`: in the newer, not in the older.
 *   - `removed`: in the older, not in the newer.
 *   - `moved`: a shape in both whose place (x, y, rotation) changed and
 *     nothing else; a binding is never moved.
 *   - `modified`: in both, anything else changed (props, parent, order, type,
 *     a binding's ends or props).
 *   - `unchanged`: the same record.
 *
 * The document and page records are not compared (one page, decision 388).
 * Pure and client-safe: the compare view draws the newer version with these
 * classes and lists them beside it.
 *
 * Adapted from inflect-compliance (`src/lib/processes/canvas-diff.ts` at
 * 5528464, BUSL-1.1; PROVENANCE.md): the classes, the summary and the
 * one-pass shape are inflect's; the snapshot is a canvas's records keyed by
 * id instead of a process map's nodes and edges, and a record's fields are
 * compared through `stableJson` instead of `JSON.stringify`.
 */
import { stableJson } from './restore';
import type { CanvasBindingRecord, CanvasRecord, CanvasShapeRecord } from './schema';

export type DiffClass = 'added' | 'removed' | 'moved' | 'modified' | 'unchanged';

export interface CanvasDiff {
    shapes: Map<string, DiffClass>;
    bindings: Map<string, DiffClass>;
    summary: {
        shapesAdded: number;
        shapesRemoved: number;
        shapesMoved: number;
        shapesModified: number;
        bindingsAdded: number;
        bindingsRemoved: number;
        bindingsModified: number;
    };
}

const EPSILON = 0.5;
const differs = (a: number, b: number) => Math.abs(a - b) > EPSILON;

/** A shape with its place taken out: what is left must match for a move. */
function withoutPlace(shape: CanvasShapeRecord): Record<string, unknown> {
    const { x: _x, y: _y, rotation: _rotation, ...rest } = shape as CanvasShapeRecord & { rotation?: number };
    return rest;
}

function classifyShape(a: CanvasShapeRecord, b: CanvasShapeRecord): DiffClass {
    const ra = (a as { rotation?: number }).rotation ?? 0;
    const rb = (b as { rotation?: number }).rotation ?? 0;
    const placeChanged = differs(a.x, b.x) || differs(a.y, b.y) || Math.abs(ra - rb) > 1e-6;
    const restChanged = stableJson(withoutPlace(a)) !== stableJson(withoutPlace(b));
    if (!placeChanged && !restChanged) return 'unchanged';
    if (placeChanged && !restChanged) return 'moved';
    return 'modified';
}

function classifyBinding(a: CanvasBindingRecord, b: CanvasBindingRecord): DiffClass {
    return stableJson(a) === stableJson(b) ? 'unchanged' : 'modified';
}

function split(records: Iterable<CanvasRecord>): { shapes: Map<string, CanvasShapeRecord>; bindings: Map<string, CanvasBindingRecord> } {
    const shapes = new Map<string, CanvasShapeRecord>();
    const bindings = new Map<string, CanvasBindingRecord>();
    for (const r of records) {
        if (r.typeName === 'shape') shapes.set(r.id, r as CanvasShapeRecord);
        else if (r.typeName === 'binding') bindings.set(r.id, r as CanvasBindingRecord);
    }
    return { shapes, bindings };
}

/** The diff from `base` (the older version) to `next` (the newer). */
export function computeCanvasDiff(base: Iterable<CanvasRecord>, next: Iterable<CanvasRecord>): CanvasDiff {
    const a = split(base);
    const b = split(next);
    const shapes = new Map<string, DiffClass>();
    const bindings = new Map<string, DiffClass>();
    const summary = { shapesAdded: 0, shapesRemoved: 0, shapesMoved: 0, shapesModified: 0, bindingsAdded: 0, bindingsRemoved: 0, bindingsModified: 0 };

    for (const [id, shape] of a.shapes) {
        const after = b.shapes.get(id);
        if (!after) {
            shapes.set(id, 'removed');
            summary.shapesRemoved += 1;
            continue;
        }
        const c = classifyShape(shape, after);
        shapes.set(id, c);
        if (c === 'moved') summary.shapesMoved += 1;
        if (c === 'modified') summary.shapesModified += 1;
    }
    for (const id of b.shapes.keys()) {
        if (a.shapes.has(id)) continue;
        shapes.set(id, 'added');
        summary.shapesAdded += 1;
    }

    for (const [id, binding] of a.bindings) {
        const after = b.bindings.get(id);
        if (!after) {
            bindings.set(id, 'removed');
            summary.bindingsRemoved += 1;
            continue;
        }
        const c = classifyBinding(binding, after);
        bindings.set(id, c);
        if (c === 'modified') summary.bindingsModified += 1;
    }
    for (const id of b.bindings.keys()) {
        if (a.bindings.has(id)) continue;
        bindings.set(id, 'added');
        summary.bindingsAdded += 1;
    }

    return { shapes, bindings, summary };
}

/** Did anything change? */
export function hasCanvasChanges(diff: CanvasDiff): boolean {
    return Object.values(diff.summary).some((n) => n > 0);
}
