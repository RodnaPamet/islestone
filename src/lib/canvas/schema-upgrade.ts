/**
 * The canvas schema's upgrade path (sub-phase 4.2c; decision 387: "an upgrade
 * carries a tested transform run by the server"; ADR 0005, Consequences;
 * `docs/canvas.md`, "Revisions").
 *
 * The collaboration server runs `upgradeCanvasDoc` on every canvas document
 * it loads, before any client syncs it, so a document is never written by two
 * revisions. Each step is a transform from one revision to the next:
 *
 *   - 1 → 2 (4.2c): revision 2 adds the work item shape and changes nothing
 *     else, so every revision-1 record is a revision-2 record as it stands.
 *     tldraw's serialised store schema changes with it (the new shape type is
 *     one more migration sequence), and this module holds no tldraw code to
 *     state it, so the step removes the stored tldraw schema and writes the
 *     new revision; the first client of revision 2 to write states its own
 *     (`yjs-binding.ts`), and every client of a revision shares one tldraw
 *     schema while tldraw is pinned (decision 379). A client still on
 *     revision 1 sees revision 2 and opens read-only ("saved by a newer
 *     version of Islestone. Reload to keep editing.").
 *   - 2 → 3 (4.4c): revision 3 admits image assets and tldraw's image shape
 *     and changes nothing else, so every revision-2 record is a revision-3
 *     record as it stands. tldraw's serialised schema does not change (the
 *     image shape and the asset sequences were always part of it; the canvas
 *     schema refused their records), so the stored one is kept and the step
 *     writes the new revision alone.
 *   - 3 → 4 (4.6a): revision 4 admits the electrical symbol, the conductor
 *     and the terminal binding and changes nothing else, so every revision-3
 *     record is a revision-4 record as it stands. tldraw's serialised schema
 *     changes with it (two shape types and a binding type are three more
 *     migration sequences), so the step removes the stored tldraw schema and
 *     writes the new revision, as 1 → 2 does; the first revision-4 writer
 *     states its own. Every canvas stored before 4.6a is a whiteboard
 *     (`Page.canvasKind`), so none holds an electrical record to carry.
 *   - 4 → 5 (4.6b): revision 5 admits `equipmentId` on the symbols the
 *     equipment library's entries are picked onto (decision 413) and changes
 *     nothing else, so every revision-4 record is a revision-5 record as it
 *     stands. tldraw's serialised schema does not change (a prop added to a
 *     shape's validator adds no migration sequence), so the stored one is
 *     kept and the step writes the new revision alone, as 2 → 3 does.
 *   - 5 → 6 (4.6c): revision 6 admits the design basis in the document
 *     record's `meta` and `maxDcAcRatio` on the inverters, and changes nothing
 *     else, so every revision-5 record is a revision-6 record as it stands.
 *     tldraw's serialised schema does not change (a document's `meta` is
 *     free JSON to tldraw, and a prop adds no migration sequence), so the
 *     stored one is kept and the step writes the new revision alone.
 *   - 6 → 7 (4.6d): revision 7 admits the title block shape, a symbol's
 *     linked `workItemId` and the bill of materials' margin in the document
 *     record's `meta`, and changes nothing else, so every revision-6 record
 *     is a revision-7 record as it stands. tldraw's serialised schema changes
 *     with it (the title block is one more shape type, one more migration
 *     sequence), so the step removes the stored tldraw schema and writes the
 *     new revision, as 3 → 4 does; the first revision-7 writer states its own.
 *   - 7 → 8 (4.6e): revision 8 admits the array layout shape, images (the
 *     underlay) on an electrical design canvas and the drawing's scale in
 *     the document record's `meta`, and changes nothing else, so every
 *     revision-7 record is a revision-8 record as it stands (the image shape
 *     and its asset are 4.4c's, unchanged). tldraw's serialised schema
 *     changes with it (the array layout is one more shape type, one more
 *     migration sequence), so the step removes the stored tldraw schema and
 *     writes the new revision, as 6 → 7 does; the first revision-8 writer
 *     states its own.
 *   - 8 → 9 (4.6f): revision 9 admits the utility-scale MV symbols (new
 *     `symbol` values of the electrical shape and their fields), the `MV`
 *     system on a terminal and a conductor, and a combiner box's rated DC
 *     voltage and rated current, and changes nothing else, so every
 *     revision-8 record is a revision-9 record as it stands. tldraw's
 *     serialised schema does not change (a prop's values and a new prop add
 *     no migration sequence, and no shape or binding type is added), so the
 *     stored one is kept and the step writes the new revision alone, as
 *     5 → 6 does.
 *   - 9 → 10 (4.6h): revision 10 admits the drawing's line style in the
 *     document record's `meta` (`lineStyle`, single-line or multi-line) and
 *     a terminal binding naming one of a terminal's cores (`dc.plus`,
 *     `ac.l1`), and changes nothing else. A stored drawing has no line
 *     style, which reads as single-line: it is converted by being left as it
 *     is, every revision-9 record a revision-10 record as it stands, every
 *     binding naming a single-line terminal its symbol has. tldraw's
 *     serialised schema does not change (a document's `meta` is free JSON to
 *     tldraw, and a binding's props keep their keys), so the stored one is
 *     kept and the step writes the new revision alone, as 8 → 9 does.
 *
 * A document with no revision (empty, never written) is left alone, and so is
 * one at a revision this code does not know (a later one): its clients read it
 * read-only until they are reloaded. Pure: a Yjs document in, changed in one
 * transaction with the caller's origin. Written fresh for Islestone.
 */
import type * as Y from 'yjs';

import { CANVAS_META_MAP, CANVAS_META_REVISION, CANVAS_META_TLDRAW_SCHEMA, CANVAS_SCHEMA_REVISION } from './schema';

export interface CanvasUpgrade {
    from: number;
    to: number;
}

/** The steps, by the revision they start from. Each must leave every record of the old revision valid at the new one. */
const STEPS: Record<number, (meta: Y.Map<unknown>) => void> = {
    1: (meta) => {
        meta.delete(CANVAS_META_TLDRAW_SCHEMA);
        meta.set(CANVAS_META_REVISION, 2);
    },
    2: (meta) => {
        meta.set(CANVAS_META_REVISION, 3);
    },
    3: (meta) => {
        meta.delete(CANVAS_META_TLDRAW_SCHEMA);
        meta.set(CANVAS_META_REVISION, 4);
    },
    4: (meta) => {
        meta.set(CANVAS_META_REVISION, 5);
    },
    5: (meta) => {
        meta.set(CANVAS_META_REVISION, 6);
    },
    6: (meta) => {
        meta.delete(CANVAS_META_TLDRAW_SCHEMA);
        meta.set(CANVAS_META_REVISION, 7);
    },
    7: (meta) => {
        meta.delete(CANVAS_META_TLDRAW_SCHEMA);
        meta.set(CANVAS_META_REVISION, 8);
    },
    8: (meta) => {
        meta.set(CANVAS_META_REVISION, 9);
    },
    9: (meta) => {
        meta.set(CANVAS_META_REVISION, 10);
    },
};

/** Carry a canvas document to `CANVAS_SCHEMA_REVISION`; `null` when it was there, empty, or past what this code knows. */
export function upgradeCanvasDoc(doc: Y.Doc, origin?: unknown): CanvasUpgrade | null {
    const meta = doc.getMap<unknown>(CANVAS_META_MAP);
    const stored = meta.get(CANVAS_META_REVISION);
    if (typeof stored !== 'number' || !Number.isInteger(stored) || stored >= CANVAS_SCHEMA_REVISION) return null;
    let at = stored;
    doc.transact(() => {
        while (at < CANVAS_SCHEMA_REVISION) {
            const step = STEPS[at];
            if (!step) return;
            step(meta);
            at += 1;
        }
    }, origin);
    return at === stored ? null : { from: stored, to: at };
}
