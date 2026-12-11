/**
 * The electrical checks in the editor (sub-phase 4.6c; owner decisions 406
 * and 407; `docs/electrical.md`, "Checks"): the drawing read from tldraw's
 * store, the checks run again whenever a symbol's or conductor's values or a
 * terminal binding changes (never when a shape only moves: a move leaves a
 * shape's props object as it was), and the design basis written to the
 * canvas's document record as the person's own edit (one undo).
 *
 * Nothing here is stored but the design basis the person types; the results
 * live in the editor's memory and are computed again on every change.
 *
 * tldraw's runtime is handed in (`react`) by `CanvasEditor.tsx`, the one door
 * to tldraw; this module imports its types only. Written fresh for Islestone.
 */
import type * as TL from 'tldraw';

import { runElectricalChecks, type ElectricalChecksReport } from '@/lib/electrical/checks/run';
import type { DrawingBinding, DrawingShape } from '@/lib/electrical/checks/graph';
import {
    CONDUCTOR_SHAPE_TYPE,
    DESIGN_BASIS_META_KEY,
    designBasisOf,
    ELECTRICAL_SHAPE_TYPE,
    TERMINAL_BINDING_TYPE,
    type DesignBasis,
    type DesignBasisFieldName,
} from '@/lib/electrical/spec';

/** The drawing as the checks read it, and the objects whose identity says whether it changed. */
function readDrawing(editor: TL.Editor): { shapes: DrawingShape[]; bindings: DrawingBinding[]; basis: DesignBasis; identity: unknown[] } {
    const shapes: DrawingShape[] = [];
    const bindings: DrawingBinding[] = [];
    const identity: unknown[] = [];
    for (const shape of editor.store.query.records('shape').get()) {
        if (shape.type !== ELECTRICAL_SHAPE_TYPE && shape.type !== CONDUCTOR_SHAPE_TYPE) continue;
        shapes.push({ id: shape.id, type: shape.type, props: shape.props });
        identity.push(shape.id, shape.props);
    }
    for (const binding of editor.store.query.records('binding').get()) {
        if (binding.type !== TERMINAL_BINDING_TYPE) continue;
        bindings.push({ id: binding.id, type: binding.type, fromId: binding.fromId, toId: binding.toId, props: binding.props });
        identity.push(binding);
    }
    const meta = editor.getDocumentSettings().meta;
    identity.push(meta);
    return { shapes, bindings, basis: designBasisOf(meta), identity };
}

const sameIdentity = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Run the checks now and after every change that can change them, handing
 * each new report and the design basis to `onReport`. Returns the stop.
 */
export function watchElectricalChecks(
    editor: TL.Editor,
    react: typeof TL.react,
    onReport: (report: ElectricalChecksReport, basis: DesignBasis) => void,
): () => void {
    let last: unknown[] | null = null;
    return react('canvas electrical checks', () => {
        const drawing = readDrawing(editor);
        if (last && sameIdentity(last, drawing.identity)) return;
        last = drawing.identity;
        onReport(runElectricalChecks(drawing, drawing.basis), drawing.basis);
    });
}

/** Set (or, with `undefined`, take off) one design basis value on the canvas's document record, as one undoable edit. */
export function writeDesignBasis(editor: TL.Editor, name: DesignBasisFieldName, value: number | undefined): void {
    const document = editor.getDocumentSettings();
    const basis: DesignBasis = { ...designBasisOf(document.meta) };
    if (value === undefined) delete basis[name];
    else basis[name] = value;
    const meta: Record<string, unknown> = {};
    if (Object.keys(basis).length > 0) meta[DESIGN_BASIS_META_KEY] = basis;
    editor.run(() => editor.store.put([{ ...document, meta: meta as TL.JsonObject }]));
}
