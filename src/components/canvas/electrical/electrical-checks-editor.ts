/**
 * The electrical checks and tables in the editor (sub-phases 4.6c and 4.6d;
 * owner decisions 406 to 408; `docs/electrical.md`, "Checks" and "Tables,
 * export and print"): the drawing read from tldraw's store, the checks, the
 * string table and the bill of materials computed again whenever a symbol's,
 * conductor's or title block's values or a terminal binding changes (never
 * when a shape only moves: a move leaves a shape's props object as it was),
 * and the design basis and the conductor margin written to the canvas's
 * document record as the person's own edit (one undo), each beside the other.
 *
 * Nothing here is stored but the values the person types; the results live
 * in the editor's memory and are computed again on every change.
 *
 * tldraw's runtime is handed in (`react`) by `CanvasEditor.tsx`, the one door
 * to tldraw; this module imports its types only. Written fresh for Islestone.
 */
import type * as TL from 'tldraw';

import { runElectricalChecks, type ElectricalChecksReport } from '@/lib/electrical/checks/run';
import { buildElectricalGraph, type DrawingBinding, type DrawingShape } from '@/lib/electrical/checks/graph';
import {
    BILL_OF_MATERIALS_META_KEY,
    billOfMaterialsSettingsOf,
    CONDUCTOR_SHAPE_TYPE,
    DESIGN_BASIS_META_KEY,
    designBasisOf,
    ELECTRICAL_SHAPE_TYPE,
    TERMINAL_BINDING_TYPE,
    TITLE_BLOCK_SHAPE_TYPE,
    type BillOfMaterialsSettings,
    type DesignBasis,
    type DesignBasisFieldName,
} from '@/lib/electrical/spec';
import { billOfMaterialsOf, stringTableOf, titleBlockOf, type ElectricalTables } from '@/lib/electrical/tables';

/** The drawing as the checks read it, and the objects whose identity says whether it changed. */
function readDrawing(editor: TL.Editor): { shapes: DrawingShape[]; bindings: DrawingBinding[]; meta: unknown; basis: DesignBasis; identity: unknown[] } {
    const shapes: DrawingShape[] = [];
    const bindings: DrawingBinding[] = [];
    const identity: unknown[] = [];
    for (const shape of editor.store.query.records('shape').get()) {
        if (shape.type !== ELECTRICAL_SHAPE_TYPE && shape.type !== CONDUCTOR_SHAPE_TYPE && shape.type !== TITLE_BLOCK_SHAPE_TYPE) continue;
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
    return { shapes, bindings, meta, basis: designBasisOf(meta), identity };
}

const sameIdentity = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/** What the watcher hands on: the checks, the tables and what the person typed on the document. */
export interface ElectricalReading {
    report: ElectricalChecksReport;
    basis: DesignBasis;
    tables: ElectricalTables;
    billSettings: BillOfMaterialsSettings;
}

/**
 * Run the checks and the tables now and after every change that can change
 * them, handing each new reading to `onReading`. Returns the stop.
 */
export function watchElectricalChecks(editor: TL.Editor, react: typeof TL.react, onReading: (reading: ElectricalReading) => void): () => void {
    let last: unknown[] | null = null;
    return react('canvas electrical checks', () => {
        const drawing = readDrawing(editor);
        if (last && sameIdentity(last, drawing.identity)) return;
        last = drawing.identity;
        const graph = buildElectricalGraph(drawing);
        const billSettings = billOfMaterialsSettingsOf(drawing.meta);
        onReading({
            report: runElectricalChecks(drawing, drawing.basis),
            basis: drawing.basis,
            tables: { stringTable: stringTableOf(graph, drawing.basis), billOfMaterials: billOfMaterialsOf(graph, billSettings), titleBlock: titleBlockOf(drawing.shapes) },
            billSettings,
        });
    });
}

/** Put one key of the document record's `meta` (or take it off, when empty), keeping every other key, as one undoable edit. */
function writeMetaKey(editor: TL.Editor, key: string, value: Record<string, number>): void {
    const document = editor.getDocumentSettings();
    const meta: Record<string, unknown> = { ...(document.meta as Record<string, unknown>) };
    if (Object.keys(value).length > 0) meta[key] = value;
    else delete meta[key];
    editor.run(() => editor.store.put([{ ...document, meta: meta as TL.JsonObject }]));
}

/** Set (or, with `undefined`, take off) one design basis value on the canvas's document record, as one undoable edit. */
export function writeDesignBasis(editor: TL.Editor, name: DesignBasisFieldName, value: number | undefined): void {
    const basis: DesignBasis = { ...designBasisOf(editor.getDocumentSettings().meta) };
    if (value === undefined) delete basis[name];
    else basis[name] = value;
    writeMetaKey(editor, DESIGN_BASIS_META_KEY, basis);
}

/** Set (or take off) the bill of materials' conductor margin (4.6d), as one undoable edit. */
export function writeConductorMargin(editor: TL.Editor, value: number | undefined): void {
    const settings: BillOfMaterialsSettings = { ...billOfMaterialsSettingsOf(editor.getDocumentSettings().meta) };
    if (value === undefined) delete settings.conductorMarginPct;
    else settings.conductorMarginPct = value;
    writeMetaKey(editor, BILL_OF_MATERIALS_META_KEY, settings);
}
