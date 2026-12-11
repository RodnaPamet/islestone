/**
 * The canvas projection and operation set (sub-phase 4.2b; decisions 387 to
 * 389): what the store path derives from a canvas's document, and the
 * private port's checked, all-or-nothing changes.
 */
import * as Y from 'yjs';

import { applyCanvasOperations, CanvasOperationsSchema } from '@/lib/canvas/operations';
import { projectCanvasDoc } from '@/lib/canvas/projection';
import { CANVAS_LIMITS, CANVAS_META_MAP, CANVAS_META_REVISION, CANVAS_RECORDS_MAP, CANVAS_SCHEMA_REVISION } from '@/lib/canvas/schema';
import { ALL_RECORDS, ASSET, IMAGE, IMAGE_ATTACHMENT_ID, ARROW, BINDING_END, BINDING_START, DOCUMENT, FRAME, GEO, LISTS_NOTE, LISTS_PLAIN_TEXT, NOTE, PAGE, richText, TEXT, WORK_ITEM } from '../../fixtures/canvas/records';

function docWith(records: ReadonlyArray<Record<string, unknown>>, extra: Record<string, unknown> = {}): Y.Doc {
    const doc = new Y.Doc();
    const map = doc.getMap<unknown>(CANVAS_RECORDS_MAP);
    doc.transact(() => {
        for (const r of records) map.set(r.id as string, r);
        for (const [k, v] of Object.entries(extra)) map.set(k, v);
    });
    return doc;
}

const shape = (n: number) => ({ ...NOTE, id: `shape:n${n}`, y: n, props: { ...NOTE.props, richText: richText(`note ${n}`) } });

describe('projectCanvasDoc', () => {
    it('projects the validated records sorted by id, at the canvas revision', () => {
        const projection = projectCanvasDoc(docWith(ALL_RECORDS));
        expect(projection.content.revision).toBe(CANVAS_SCHEMA_REVISION);
        expect(projection.content.records.map((r) => r.id)).toEqual(ALL_RECORDS.map((r) => r.id).sort());
        expect(Object.values(projection.drops).every((n) => n === 0)).toBe(true);
        expect(projection.over).toBeNull();
    });

    it('drops and counts what it refuses, by reason', () => {
        const projection = projectCanvasDoc(
            docWith([DOCUMENT, PAGE, TEXT, ARROW, BINDING_START], {
                'shape:forged': { ...GEO, id: 'shape:forged', props: { ...GEO.props, url: 'javascript:alert(1)' } },
                'video:a': { id: 'video:a', typeName: 'video' },
                'shape:wrongkey': TEXT,
                'page:two': { ...PAGE, id: 'page:two' },
                'shape:orphan': { ...TEXT, id: 'shape:orphan', parentId: 'shape:gone' },
            }),
        );
        // BINDING_START names the note, which is not on this canvas.
        expect(projection.drops).toEqual({ type: 1, invalid: 1, key: 1, extraPage: 1, kind: 0, orphan: 1, dangling: 1, file: 0 });
        expect(projection.content.records.map((r) => r.id)).toEqual(['document:document', 'page:page', 'shape:arrow1', 'shape:text1']);
    });

    it("keeps an image only while its asset names one of the page's own embedded attachments (4.4c)", () => {
        const own = projectCanvasDoc(docWith([DOCUMENT, PAGE, ASSET, IMAGE]), 'whiteboard', { embeddedIds: new Set([IMAGE_ATTACHMENT_ID]) });
        expect(own.content.records.map((r) => r.id)).toEqual(['asset:img1', 'document:document', 'page:page', 'shape:image1']);
        expect(own.attachmentIds).toEqual([IMAGE_ATTACHMENT_ID]);
        expect(Object.values(own.drops).every((n) => n === 0)).toBe(true);

        // Another page's attachment (or a removed one): the asset is refused as `file`, its image goes with it.
        const foreign = projectCanvasDoc(docWith([DOCUMENT, PAGE, ASSET, IMAGE]), 'whiteboard', { embeddedIds: new Set(['cmanotherpagesattachment01']) });
        expect(foreign.content.records.map((r) => r.id)).toEqual(['document:document', 'page:page']);
        expect(foreign.drops).toMatchObject({ file: 1, dangling: 1 });
        expect(foreign.attachmentIds).toEqual([]);

        // An asset no image names is left out of the content, and an image whose asset is missing too.
        const unused = projectCanvasDoc(docWith([DOCUMENT, PAGE, ASSET]), 'whiteboard', { embeddedIds: new Set([IMAGE_ATTACHMENT_ID]) });
        expect(unused.content.records.map((r) => r.id)).toEqual(['document:document', 'page:page']);
        const dangling = projectCanvasDoc(docWith([DOCUMENT, PAGE, IMAGE]), 'whiteboard', { embeddedIds: new Set([IMAGE_ATTACHMENT_ID]) });
        expect(dangling.content.records.map((r) => r.id)).toEqual(['document:document', 'page:page']);
        expect(dangling.drops.dangling).toBe(1);

        // An asset with a URL never reaches the content, whatever the page holds.
        const url = projectCanvasDoc(docWith([DOCUMENT, PAGE, IMAGE], { 'asset:img1': { ...ASSET, props: { ...ASSET.props, src: 'https://example.com/a.png' } } }), 'whiteboard', { embeddedIds: new Set([IMAGE_ATTACHMENT_ID]) });
        expect(url.content.records.map((r) => r.id)).toEqual(['document:document', 'page:page']);
        expect(url.drops).toMatchObject({ invalid: 1, dangling: 1 });
    });

    it('orders the texts by reading order: shapes by position, a frame with what it holds, then connector labels', () => {
        const inFrame = { ...NOTE, id: 'shape:inframe', parentId: FRAME.id, x: 5, y: 5, props: { ...NOTE.props, richText: richText('Inside') } };
        const projection = projectCanvasDoc(docWith([DOCUMENT, PAGE, TEXT, NOTE, GEO, FRAME, ARROW, inFrame]));
        expect(projection.texts).toEqual(['Hello', 'A sticky', 'Box', 'Plan', 'Inside', 'next']);
    });

    it("projects a list's text a line an item, with its bullets, numbers and indentation (decision 505)", () => {
        const projection = projectCanvasDoc(docWith([DOCUMENT, PAGE, TEXT, LISTS_NOTE]));
        expect(projection.texts).toEqual(['Hello', LISTS_PLAIN_TEXT]);
        expect(projection.content.records.map((r) => r.id)).toContain(LISTS_NOTE.id);
    });

    it('counts the caps over the raw entries, so a refused record still counts', () => {
        const many = Array.from({ length: CANVAS_LIMITS.shapes }, (_, i) => shape(i));
        expect(projectCanvasDoc(docWith([DOCUMENT, PAGE, ...many])).over).toBeNull();
        const past = projectCanvasDoc(docWith([DOCUMENT, PAGE, ...many], { 'shape:junk': { typeName: 'shape' } }));
        expect(past.over).toEqual({ cap: 'shapes', count: CANVAS_LIMITS.shapes + 1, limit: CANVAS_LIMITS.shapes });
    });

    it("holds decision 389's caps, H4's final values (docs/porting/maps/H4.md)", () => {
        expect(CANVAS_LIMITS).toEqual({ shapes: 2_000, bindings: 4_000, workItemShapes: 500, textPerShape: 2_000 });
    });

    it('holds 4,000 bindings, counted over the raw entries (H4)', () => {
        const bindings = (n: number) => Array.from({ length: n }, (_, i) => ({ ...BINDING_START, id: `binding:x${i}` }));
        const base = [DOCUMENT, PAGE, NOTE, GEO, ARROW];
        expect(projectCanvasDoc(docWith([...base, ...bindings(CANVAS_LIMITS.bindings)])).over).toBeNull();
        expect(projectCanvasDoc(docWith([...base, ...bindings(CANVAS_LIMITS.bindings + 1)])).over).toEqual({
            cap: 'bindings', count: CANVAS_LIMITS.bindings + 1, limit: CANVAS_LIMITS.bindings,
        });
        // A forged binding the schema refuses still counts.
        const forged = projectCanvasDoc(docWith([...base, ...bindings(CANVAS_LIMITS.bindings)], { 'binding:junk': { typeName: 'binding' } }));
        expect(forged.over).toMatchObject({ cap: 'bindings', count: CANVAS_LIMITS.bindings + 1 });
    });

    it('names the items the kept work item shapes name, sorted and each once (4.2c, decision 392)', () => {
        const again = { ...WORK_ITEM, id: 'shape:item2', x: 900 };
        const other = { ...WORK_ITEM, id: 'shape:item3', props: { ...WORK_ITEM.props, workItemId: 'cmaaa' } };
        const orphan = { ...WORK_ITEM, id: 'shape:item4', parentId: 'shape:gone', props: { ...WORK_ITEM.props, workItemId: 'cmorphan' } };
        const projection = projectCanvasDoc(docWith([DOCUMENT, PAGE, TEXT, WORK_ITEM, again, other, orphan]));
        expect(projection.workItemIds).toEqual(['cmaaa', WORK_ITEM.props.workItemId]);
        // An item shape holds no text of its own.
        expect(projection.texts).toEqual(['Hello']);
        expect(projection.counts).toEqual({ shapes: 5, bindings: 0, workItemShapes: 4 });
        expect(projectCanvasDoc(docWith([DOCUMENT, PAGE, TEXT])).workItemIds).toEqual([]);
    });

    it('holds 500 work item shapes, counted among the shapes and on their own (decision 389)', () => {
        const items = (n: number) => Array.from({ length: n }, (_, i) => ({ ...WORK_ITEM, id: `shape:wi${i}`, props: { ...WORK_ITEM.props, workItemId: `cm${i}` } }));
        expect(projectCanvasDoc(docWith([DOCUMENT, PAGE, ...items(CANVAS_LIMITS.workItemShapes)])).over).toBeNull();
        expect(projectCanvasDoc(docWith([DOCUMENT, PAGE, ...items(CANVAS_LIMITS.workItemShapes + 1)])).over).toEqual({
            cap: 'workItemShapes', count: CANVAS_LIMITS.workItemShapes + 1, limit: CANVAS_LIMITS.workItemShapes,
        });
        // A forged item shape the schema refuses still counts against the cap.
        const forged = { ...WORK_ITEM, id: 'shape:forged', props: { workItemId: '<x>' } };
        const past = projectCanvasDoc(docWith([DOCUMENT, PAGE, ...items(CANVAS_LIMITS.workItemShapes), forged]));
        expect(past.over).toMatchObject({ cap: 'workItemShapes', count: CANVAS_LIMITS.workItemShapes + 1 });
        expect(past.drops.invalid).toBe(1);
    });

    it('reads the meta the binding wrote', () => {
        const doc = docWith([DOCUMENT, PAGE]);
        doc.getMap(CANVAS_META_MAP).set(CANVAS_META_REVISION, CANVAS_SCHEMA_REVISION);
        expect(projectCanvasDoc(doc).revision).toBe(CANVAS_SCHEMA_REVISION);
        expect(projectCanvasDoc(docWith([])).revision).toBeNull();
    });
});

describe('applyCanvasOperations', () => {
    const base = () => docWith([DOCUMENT, PAGE, NOTE, GEO]);
    const ids = (doc: Y.Doc) => [...doc.getMap(CANVAS_RECORDS_MAP).keys()].sort();

    it('adds, changes and removes in one transaction with the given origin', () => {
        const doc = base();
        const origins: unknown[] = [];
        doc.on('afterTransaction', (tx) => origins.push(tx.origin));
        const origin = { port: true };
        const ops = CanvasOperationsSchema.parse([
            { op: 'add', records: [ARROW, BINDING_START, BINDING_END] },
            { op: 'setProps', id: GEO.id, props: { color: 'red' } },
        ]);
        expect(applyCanvasOperations(doc, ops, origin)).toEqual({ ok: true, changed: 4 });
        expect(origins).toEqual([origin]);
        expect((doc.getMap(CANVAS_RECORDS_MAP).get(GEO.id) as { props: { color: string } }).props.color).toBe('red');
        expect(doc.getMap(CANVAS_META_MAP).get(CANVAS_META_REVISION)).toBe(CANVAS_SCHEMA_REVISION);
        // Removing a shape takes the bindings touching it.
        expect(applyCanvasOperations(doc, [{ op: 'remove', ids: [NOTE.id] }], origin)).toEqual({ ok: true, changed: 2 });
        expect(ids(doc)).toEqual(['binding:b2', 'document:document', 'page:page', 'shape:arrow1', 'shape:geo1']);
    });

    it('refuses the whole set when one operation does not hold, and changes nothing', () => {
        const cases: Array<[unknown[], string]> = [
            [[{ op: 'add', records: [TEXT] }, { op: 'add', records: [{ ...GEO, id: 'shape:bad', props: { ...GEO.props, url: 'javascript:x' } }] }], 'INVALID_RECORD'],
            [[{ op: 'add', records: [NOTE] }], 'EXISTS'],
            [[{ op: 'setProps', id: 'shape:nope', props: {} }], 'NOT_FOUND'],
            [[{ op: 'setProps', id: NOTE.id, props: { color: 'tartan' } }], 'INVALID_RECORD'],
            [[{ op: 'add', records: [{ ...TEXT, parentId: 'shape:missing' }] }], 'NOT_ON_CANVAS'],
            [[{ op: 'add', records: [{ ...BINDING_START, fromId: NOTE.id }] }], 'NOT_ON_CANVAS'],
            [[{ op: 'remove', ids: ['shape:nope'] }], 'NOT_FOUND'],
            [[{ op: 'add', records: [DOCUMENT] }], 'INVALID_RECORD'],
        ];
        for (const [ops, reason] of cases) {
            const doc = base();
            const before = ids(doc);
            expect(applyCanvasOperations(doc, CanvasOperationsSchema.parse(ops), null)).toMatchObject({ ok: false, reason });
            expect(ids(doc)).toEqual(before);
        }
    });

    it('refuses a set that would pass a cap (decision 389)', () => {
        const doc = docWith([DOCUMENT, PAGE, ...Array.from({ length: CANVAS_LIMITS.shapes - 1 }, (_, i) => shape(i))]);
        expect(applyCanvasOperations(doc, [{ op: 'add', records: [TEXT] }], null)).toMatchObject({ ok: true });
        expect(applyCanvasOperations(doc, [{ op: 'add', records: [{ ...TEXT, id: 'shape:one-more' }] }], null)).toEqual({
            ok: false, reason: 'OVER_CAP', cap: 'shapes', count: CANVAS_LIMITS.shapes + 1, limit: CANVAS_LIMITS.shapes,
        });
    });

    it('parses only operations of the set', () => {
        expect(CanvasOperationsSchema.safeParse([{ op: 'replaceAll', records: [] }]).success).toBe(false);
        expect(CanvasOperationsSchema.safeParse([]).success).toBe(false);
        expect(CanvasOperationsSchema.safeParse([{ op: 'remove', ids: ['document:document'] }]).success).toBe(false);
    });
});
