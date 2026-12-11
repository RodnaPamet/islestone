/**
 * The canvas schema's upgrade (sub-phase 4.2c; decision 387: "an upgrade
 * carries a tested transform run by the server"): a revision-1 document is
 * carried to the current revision whole, in one transaction, and a revision-2 client's
 * binding then edits it and states its own tldraw schema.
 */
import * as Y from 'yjs';

import { projectCanvasDoc } from '@/lib/canvas/projection';
import { CANVAS_META_MAP, CANVAS_META_REVISION, CANVAS_META_TLDRAW_SCHEMA, CANVAS_RECORDS_MAP, CANVAS_SCHEMA_REVISION } from '@/lib/canvas/schema';
import { upgradeCanvasDoc } from '@/lib/canvas/schema-upgrade';
import { bindCanvas } from '@/lib/canvas/yjs-binding';
import { DOCUMENT, NOTE, PAGE, TEXT } from '../../fixtures/canvas/records';
import { headlessCanvasStore } from '../../helpers/canvas-store';

/** A document as 4.2b's binding left it: revision 1 and its tldraw schema. */
function revisionOne(): Y.Doc {
    const doc = new Y.Doc();
    const records = doc.getMap<unknown>(CANVAS_RECORDS_MAP);
    const meta = doc.getMap<unknown>(CANVAS_META_MAP);
    doc.transact(() => {
        for (const r of [DOCUMENT, PAGE, TEXT, NOTE]) records.set(r.id, r);
        meta.set(CANVAS_META_REVISION, 1);
        meta.set(CANVAS_META_TLDRAW_SCHEMA, { schemaVersion: 2, sequences: { 'com.tldraw.shape.note': 9 } });
    });
    return doc;
}

describe('upgradeCanvasDoc', () => {
    it('is at revision 10', () => {
        expect(CANVAS_SCHEMA_REVISION).toBe(10);
    });

    it('carries a revision-1 document to revision 10 in one transaction with the given origin, its records untouched', () => {
        const doc = revisionOne();
        const before = JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON());
        const origins: unknown[] = [];
        doc.on('afterTransaction', (tx) => origins.push(tx.origin));
        const origin = { server: true };
        expect(upgradeCanvasDoc(doc, origin)).toEqual({ from: 1, to: 10 });
        expect(origins).toEqual([origin]);
        const meta = doc.getMap(CANVAS_META_MAP);
        expect(meta.get(CANVAS_META_REVISION)).toBe(10);
        expect(meta.has(CANVAS_META_TLDRAW_SCHEMA)).toBe(false);
        expect(JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON())).toBe(before);
        expect(projectCanvasDoc(doc).revision).toBe(10);
    });

    it('carries a revision-2 document to revision 10, its records untouched (4.4c: images added; 4.6a: the electrical shapes; 4.6b: equipmentId)', () => {
        const doc = revisionOne();
        doc.getMap<unknown>(CANVAS_META_MAP).set(CANVAS_META_REVISION, 2);
        const before = JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON());
        expect(upgradeCanvasDoc(doc)).toEqual({ from: 2, to: 10 });
        expect(doc.getMap(CANVAS_META_MAP).get(CANVAS_META_REVISION)).toBe(10);
        expect(JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON())).toBe(before);
    });

    it("carries a revision-3 document to revision 10 by dropping the stored tldraw schema (4.6a: the electrical shapes and the terminal binding join tldraw's), its records untouched", () => {
        const doc = revisionOne();
        doc.getMap<unknown>(CANVAS_META_MAP).set(CANVAS_META_REVISION, 3);
        const before = JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON());
        expect(upgradeCanvasDoc(doc)).toEqual({ from: 3, to: 10 });
        const meta = doc.getMap(CANVAS_META_MAP);
        expect(meta.get(CANVAS_META_REVISION)).toBe(10);
        expect(meta.has(CANVAS_META_TLDRAW_SCHEMA)).toBe(false);
        expect(JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON())).toBe(before);
    });

    it("carries a revision-4 document to revision 10 dropping the stored tldraw schema at 6 → 7 (4.6b's equipmentId added no migration sequence; 4.6d's title block joins tldraw's shapes), its records untouched", () => {
        const doc = revisionOne();
        const meta = doc.getMap<unknown>(CANVAS_META_MAP);
        meta.set(CANVAS_META_REVISION, 4);
        const before = JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON());
        expect(upgradeCanvasDoc(doc)).toEqual({ from: 4, to: 10 });
        expect(meta.get(CANVAS_META_REVISION)).toBe(10);
        expect(meta.has(CANVAS_META_TLDRAW_SCHEMA)).toBe(false);
        expect(JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON())).toBe(before);
    });

    it("carries a revision-5 document to revision 10 dropping the stored tldraw schema at 6 → 7 (4.6c's design basis added no migration sequence; 4.6d's title block joins tldraw's shapes), its records untouched", () => {
        const doc = revisionOne();
        const meta = doc.getMap<unknown>(CANVAS_META_MAP);
        meta.set(CANVAS_META_REVISION, 5);
        const before = JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON());
        expect(upgradeCanvasDoc(doc)).toEqual({ from: 5, to: 10 });
        expect(meta.get(CANVAS_META_REVISION)).toBe(10);
        expect(meta.has(CANVAS_META_TLDRAW_SCHEMA)).toBe(false);
        expect(JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON())).toBe(before);
    });

    it("carries a revision-6 document to revision 10 by dropping the stored tldraw schema (4.6d: the title block joins tldraw's shapes; a symbol's workItemId and the margin add no sequence), its records untouched", () => {
        const doc = revisionOne();
        const meta = doc.getMap<unknown>(CANVAS_META_MAP);
        meta.set(CANVAS_META_REVISION, 6);
        const before = JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON());
        expect(upgradeCanvasDoc(doc)).toEqual({ from: 6, to: 10 });
        expect(meta.get(CANVAS_META_REVISION)).toBe(10);
        expect(meta.has(CANVAS_META_TLDRAW_SCHEMA)).toBe(false);
        expect(JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON())).toBe(before);
    });

    it("carries a revision-7 document to revision 10 by dropping the stored tldraw schema (4.6e: the array layout joins tldraw's shapes; images on an electrical design and the scale add no sequence), its records untouched", () => {
        const doc = revisionOne();
        const meta = doc.getMap<unknown>(CANVAS_META_MAP);
        meta.set(CANVAS_META_REVISION, 7);
        const before = JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON());
        expect(upgradeCanvasDoc(doc)).toEqual({ from: 7, to: 10 });
        expect(meta.get(CANVAS_META_REVISION)).toBe(10);
        expect(meta.has(CANVAS_META_TLDRAW_SCHEMA)).toBe(false);
        expect(JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON())).toBe(before);
    });

    it("carries a revision-8 document to revision 10 keeping the stored tldraw schema (4.6f: the MV symbols, the MV system and a combiner box's ratings add no shape type and no sequence), its records untouched", () => {
        const doc = revisionOne();
        const meta = doc.getMap<unknown>(CANVAS_META_MAP);
        meta.set(CANVAS_META_REVISION, 8);
        const schema = meta.get(CANVAS_META_TLDRAW_SCHEMA);
        const before = JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON());
        expect(upgradeCanvasDoc(doc)).toEqual({ from: 8, to: 10 });
        expect(meta.get(CANVAS_META_REVISION)).toBe(10);
        expect(meta.get(CANVAS_META_TLDRAW_SCHEMA)).toEqual(schema);
        expect(JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON())).toBe(before);
    });

    it("carries a revision-9 document to revision 10 keeping the stored tldraw schema and every record (4.6h: a drawing with no line style stays single-line; the line style and a core's terminal id add no shape type and no sequence)", () => {
        const doc = revisionOne();
        const meta = doc.getMap<unknown>(CANVAS_META_MAP);
        meta.set(CANVAS_META_REVISION, 9);
        const schema = meta.get(CANVAS_META_TLDRAW_SCHEMA);
        const before = JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON());
        expect(upgradeCanvasDoc(doc)).toEqual({ from: 9, to: 10 });
        expect(meta.get(CANVAS_META_REVISION)).toBe(10);
        expect(meta.get(CANVAS_META_TLDRAW_SCHEMA)).toEqual(schema);
        expect(JSON.stringify(doc.getMap(CANVAS_RECORDS_MAP).toJSON())).toBe(before);
        const document = doc.getMap<Record<string, unknown>>(CANVAS_RECORDS_MAP).get(DOCUMENT.id);
        expect((document?.meta as Record<string, unknown> | undefined)?.lineStyle).toBeUndefined();
    });

    it('leaves an empty, a current and a later document alone', () => {
        const empty = new Y.Doc();
        expect(upgradeCanvasDoc(empty)).toBeNull();
        expect(empty.getMap(CANVAS_META_MAP).size).toBe(0);
        const current = revisionOne();
        upgradeCanvasDoc(current);
        expect(upgradeCanvasDoc(current)).toBeNull();
        const later = new Y.Doc();
        later.getMap(CANVAS_META_MAP).set(CANVAS_META_REVISION, 11);
        expect(upgradeCanvasDoc(later)).toBeNull();
        expect(later.getMap(CANVAS_META_MAP).get(CANVAS_META_REVISION)).toBe(11);
    });

    it("lets a revision-2 client edit the upgraded document and state its own schema; a revision-1 document stays read-only", () => {
        const stale = revisionOne();
        const staleStore = headlessCanvasStore();
        const staleBinding = bindCanvas({ doc: stale, store: staleStore, editable: true });
        expect(staleBinding.status().mode).toBe('otherVersion');
        staleBinding.destroy();

        const doc = revisionOne();
        upgradeCanvasDoc(doc);
        const store = headlessCanvasStore();
        const binding = bindCanvas({ doc, store, editable: true });
        expect(binding.status().mode).toBe('editing');
        store.put([{ ...NOTE, id: 'shape:after', x: 900 } as never]);
        expect(doc.getMap(CANVAS_RECORDS_MAP).has('shape:after')).toBe(true);
        expect(doc.getMap(CANVAS_META_MAP).get(CANVAS_META_TLDRAW_SCHEMA)).toEqual(store.schema.serialize());
        binding.destroy();
    });
});
