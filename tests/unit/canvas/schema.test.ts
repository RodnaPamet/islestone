/**
 * The canvas schema (sub-phase 4.2b; decisions 387 to 389): Islestone's
 * allowlist and tldraw 3.15.6's own validators accept the same records, and
 * Islestone's refuses what a forged client could send.
 */
import { createRequire } from 'node:module';
import path from 'node:path';

import { createTLSchema, defaultBindingSchemas, defaultShapeSchemas } from '@tldraw/tlschema';

import {
    CANVAS_LIMITS,
    CANVAS_LIST_DEPTH,
    CANVAS_SHAPE_TYPES,
    isAllowedCanvasUrl,
    parseCanvasRecord,
    richTextPlainText,
    shapeText,
    tldrawSchemaKey,
    canvasAttachmentIdOf,
    canvasRecordForDoc,
    canvasRecordForStore,
    TldrawStoreSchemaSchema,
    type CanvasShapeRecord,
    WORK_ITEM_SHAPE_PROPS,
    WORK_ITEM_SHAPE_TYPE,
} from '@/lib/canvas/schema';
import {
    ALL_RECORDS,
    ARROW,
    ASSET,
    BINDING_START,
    FRAME,
    GEO,
    IMAGE,
    IMAGE_ATTACHMENT_ID,
    LISTS_NOTE,
    LISTS_PLAIN_TEXT,
    LISTS_RICH_TEXT,
    NOTE,
    richText,
    SHAPES,
    TEXT,
    WORK_ITEM,
} from '../../fixtures/canvas/records';

// The editor registers the work item shape (4.2c) with tldraw beside its own shapes.
const tl = createTLSchema({ shapes: { ...defaultShapeSchemas, [WORK_ITEM_SHAPE_TYPE]: { props: WORK_ITEM_SHAPE_PROPS } }, bindings: defaultBindingSchemas });
/**
 * tldraw's own Tiptap 2 schema (the nested packages tldraw 3.15.6 carries, as
 * its `tipTapDefaultExtensions` configure the starter kit): rich text a shape
 * holds must also be a document tldraw's editor can open.
 */
const fromTldraw = createRequire(path.resolve(__dirname, '../../../node_modules/tldraw/package.json')) as (name: string) => Record<string, unknown>;
const { getSchema } = fromTldraw('@tiptap/core') as { getSchema(ext: unknown[]): { nodeFromJSON(json: unknown): { check(): void } } };
const tiptapSchema = getSchema([
    (fromTldraw('@tiptap/starter-kit').default as { configure(o: Record<string, unknown>): unknown }).configure({ blockquote: false, codeBlock: false, horizontalRule: false }),
    fromTldraw('@tiptap/extension-highlight').default,
    fromTldraw('@tiptap/extension-link').default,
]);
const tiptapCheck = (doc: unknown) => tiptapSchema.nodeFromJSON(doc).check();

const tlValidate = (record: { typeName: string }) => (tl.types as unknown as Record<string, { validate(r: unknown): unknown }>)[record.typeName]!.validate(record);

describe('the canvas schema', () => {
    it.each(ALL_RECORDS.map((r) => [r.id, r] as const))('%s is valid under tldraw and under Islestone', (_id, record) => {
        // tldraw's store holds an asset's `src` in its own `asset:` form (4.4c); the document holds Islestone's.
        expect(() => tlValidate(canvasRecordForStore(record))).not.toThrow();
        expect(parseCanvasRecord(record)).toMatchObject({ ok: true });
    });

    it('holds a fixture for every shape kind it knows', () => {
        expect(SHAPES.map((s) => s.type).sort()).toEqual([...CANVAS_SHAPE_TYPES].sort());
    });

    it('names each kind tldraw validates with the same props (an extra prop is refused by both)', () => {
        for (const shape of SHAPES) {
            const extra = { ...shape, props: { ...shape.props, extra: 1 } };
            expect(() => tlValidate(extra)).toThrow();
            expect(parseCanvasRecord(extra)).toEqual({ ok: false, reason: 'invalid' });
        }
    });

    it('refuses record types and shape kinds it does not hold', () => {
        expect(parseCanvasRecord({ ...GEO, type: 'embed' })).toEqual({ ok: false, reason: 'type' });
        expect(parseCanvasRecord({ ...GEO, type: 'video' })).toEqual({ ok: false, reason: 'type' });
        expect(parseCanvasRecord({ ...ASSET, type: 'video' })).toEqual({ ok: false, reason: 'type' });
        expect(parseCanvasRecord({ ...ASSET, type: 'bookmark' })).toEqual({ ok: false, reason: 'type' });
        expect(parseCanvasRecord({ id: 'instance_presence:x', typeName: 'instance_presence' })).toEqual({ ok: false, reason: 'type' });
        expect(parseCanvasRecord({ ...BINDING_START, type: 'custom' })).toEqual({ ok: false, reason: 'type' });
        expect(parseCanvasRecord(null)).toEqual({ ok: false, reason: 'invalid' });
        expect(parseCanvasRecord([TEXT])).toEqual({ ok: false, reason: 'invalid' });
    });

    it("holds an image's file by its attachment id alone: never a URL, a data: URI, a file name or tldraw's own form (4.4c)", () => {
        const withSrc = (src: string) => ({ ...ASSET, props: { ...ASSET.props, src } });
        expect(parseCanvasRecord(ASSET)).toMatchObject({ ok: true });
        for (const src of ['https://example.com/a.png', 'http://127.0.0.1/a.png', 'data:image/png;base64,AAAA', `asset:${IMAGE_ATTACHMENT_ID}`, 'islestone-file:', 'islestone-file:../../etc', `islestone-file:${IMAGE_ATTACHMENT_ID}?x=1`, '']) {
            expect({ src, got: parseCanvasRecord(withSrc(src)) }).toEqual({ src, got: { ok: false, reason: 'invalid' } });
        }
        expect(parseCanvasRecord({ ...ASSET, props: { ...ASSET.props, name: 'site-plan.png' } })).toEqual({ ok: false, reason: 'invalid' });
        expect(parseCanvasRecord({ ...ASSET, props: { ...ASSET.props, mimeType: 'image/svg+xml' } })).toEqual({ ok: false, reason: 'invalid' });
        expect(parseCanvasRecord({ ...IMAGE, props: { ...IMAGE.props, url: 'https://example.com' } })).toEqual({ ok: false, reason: 'invalid' });
        expect(parseCanvasRecord({ ...IMAGE, props: { ...IMAGE.props, assetId: null } })).toEqual({ ok: false, reason: 'invalid' });
        expect(canvasAttachmentIdOf(ASSET.props.src)).toBe(IMAGE_ATTACHMENT_ID);
        expect(canvasAttachmentIdOf('https://example.com/a.png')).toBeNull();
    });

    it("translates an asset's src between the document and tldraw's store, and nothing else", () => {
        const stored = canvasRecordForStore(ASSET);
        expect(stored.props.src).toBe(`asset:${IMAGE_ATTACHMENT_ID}`);
        expect(canvasRecordForDoc(stored)).toEqual(ASSET);
        expect(canvasRecordForStore(GEO)).toBe(GEO);
        expect(canvasRecordForDoc(IMAGE)).toBe(IMAGE);
        // A record a peer forged with a URL is not rewritten into something that passes.
        const forged = { ...ASSET, props: { ...ASSET.props, src: 'https://example.com/a.png' } };
        expect(parseCanvasRecord(canvasRecordForDoc(forged))).toEqual({ ok: false, reason: 'invalid' });
    });

    it('refuses a link outside the rule, in a shape url and in rich text', () => {
        expect(parseCanvasRecord({ ...GEO, props: { ...GEO.props, url: 'javascript:alert(1)' } })).toMatchObject({ ok: false });
        expect(parseCanvasRecord({ ...NOTE, props: { ...NOTE.props, url: 'data:text/html,x' } })).toMatchObject({ ok: false });
        const linked = (href: string) => ({
            ...TEXT,
            props: { ...TEXT.props, richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href } }] }] }] } },
        });
        expect(parseCanvasRecord(linked('javascript:alert(1)'))).toMatchObject({ ok: false });
        expect(parseCanvasRecord(linked('https://example.com'))).toMatchObject({ ok: true });
        expect(parseCanvasRecord(linked('tel:+359888000000'))).toMatchObject({ ok: true });
        // tldraw's own `linkUrl` refuses tel: in a shape's url, so the schema does too.
        expect(isAllowedCanvasUrl('tel:+359888000000')).toBe(false);
        expect(isAllowedCanvasUrl('https://example.com')).toBe(true);
        expect(isAllowedCanvasUrl('')).toBe(true);
    });

    it('refuses rich text outside the allowlist', () => {
        const withDoc = (doc: unknown) => ({ ...TEXT, props: { ...TEXT.props, richText: doc } });
        expect(parseCanvasRecord(withDoc({ type: 'doc', content: [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'x' }] }] }))).toMatchObject({ ok: false });
        expect(parseCanvasRecord(withDoc({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'strike' }] }] }] }))).toMatchObject({ ok: false });
        expect(parseCanvasRecord(withDoc({ type: 'doc', content: [{ type: 'paragraph', attrs: { dir: 'auto' }, content: [{ type: 'text', text: 'a' }, { type: 'hardBreak' }, { type: 'text', text: 'b', marks: [{ type: 'bold' }, { type: 'highlight' }] }] }] }))).toMatchObject({ ok: true });
    });

    it('holds lists three deep (decision 505), valid under tldraw, its Tiptap and Islestone', () => {
        expect(() => tlValidate(LISTS_NOTE)).not.toThrow();
        expect(() => tiptapCheck(LISTS_RICH_TEXT)).not.toThrow();
        expect(parseCanvasRecord(LISTS_NOTE)).toMatchObject({ ok: true });
        for (const shape of SHAPES) {
            const props = shape.props as { richText?: unknown };
            if (props.richText) expect(() => tiptapCheck(props.richText)).not.toThrow();
        }
    });

    it('refuses a list nested deeper than three, an empty list, and a list item that does not start with a paragraph', () => {
        const withDoc = (doc: unknown) => ({ ...NOTE, props: { ...NOTE.props, richText: doc } });
        const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
        const nest = (levels: number): Record<string, unknown> =>
            ({ type: 'bulletList', content: [{ type: 'listItem', content: levels > 1 ? [p(`level ${levels}`), nest(levels - 1)] : [p('leaf')] }] });
        const doc = (levels: number) => ({ type: 'doc', content: [nest(levels)] });
        expect(CANVAS_LIST_DEPTH).toBe(3);
        expect(parseCanvasRecord(withDoc(doc(3)))).toMatchObject({ ok: true });
        expect(() => tiptapCheck(doc(4))).not.toThrow(); // tldraw's editor could hold it; the canvas does not
        expect(parseCanvasRecord(withDoc(doc(4)))).toMatchObject({ ok: false });
        expect(parseCanvasRecord(withDoc({ type: 'doc', content: [{ type: 'bulletList', content: [] }] }))).toMatchObject({ ok: false });
        expect(parseCanvasRecord(withDoc({ type: 'doc', content: [{ type: 'orderedList', content: [{ type: 'listItem', content: [nest(1)] }] }] }))).toMatchObject({ ok: false });
        expect(parseCanvasRecord(withDoc({ type: 'doc', content: [{ type: 'bulletList', attrs: { x: 1 }, content: [{ type: 'listItem', content: [p('a')] }] }] }))).toMatchObject({ ok: false });
        expect(parseCanvasRecord(withDoc({ type: 'doc', content: [{ type: 'orderedList', attrs: { start: 1, type: 'disc' }, content: [{ type: 'listItem', content: [p('a')] }] }] }))).toMatchObject({ ok: false });
    });

    it('holds the marks, the link rule and the text cap inside lists', () => {
        const inList = (node: Record<string, unknown>) => ({
            ...NOTE,
            props: { ...NOTE.props, richText: { type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [node] }] }] }] } },
        });
        expect(parseCanvasRecord(inList({ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }))).toMatchObject({ ok: false });
        expect(parseCanvasRecord(inList({ type: 'text', text: 'x', marks: [{ type: 'strike' }] }))).toMatchObject({ ok: false });
        expect(parseCanvasRecord(inList({ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }, { type: 'italic' }] }))).toMatchObject({ ok: true });
        expect(parseCanvasRecord(inList({ type: 'text', text: 'x'.repeat(CANVAS_LIMITS.textPerShape) }))).toMatchObject({ ok: true });
        expect(parseCanvasRecord(inList({ type: 'text', text: 'x'.repeat(CANVAS_LIMITS.textPerShape + 1) }))).toMatchObject({ ok: false });
        // Markers and indentation do not count towards the cap; the text does, at every level.
        const deep = 'y'.repeat(CANVAS_LIMITS.textPerShape - 'Plan\nFirst\nOne\nDeep\nTwo\nSecond'.length);
        const atCap = JSON.parse(JSON.stringify(LISTS_RICH_TEXT).replace('"Deep"', JSON.stringify(`Deep${deep}`)));
        expect(parseCanvasRecord({ ...NOTE, props: { ...NOTE.props, richText: atCap } })).toMatchObject({ ok: true });
        const overCap = JSON.parse(JSON.stringify(LISTS_RICH_TEXT).replace('"Deep"', JSON.stringify(`Deep${deep}z`)));
        expect(parseCanvasRecord({ ...NOTE, props: { ...NOTE.props, richText: overCap } })).toMatchObject({ ok: false });
    });

    it("reads a list's text with its bullets, numbers and indentation", () => {
        expect(richTextPlainText(LISTS_RICH_TEXT as never)).toBe(LISTS_PLAIN_TEXT);
        expect(shapeText(LISTS_NOTE as unknown as CanvasShapeRecord)).toBe(LISTS_PLAIN_TEXT);
        const from = (start: number) => ({ type: 'doc', content: [{ type: 'orderedList', attrs: { start }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }] }, { type: 'listItem', content: [{ type: 'paragraph' }] }] }] });
        expect(richTextPlainText(from(4) as never)).toBe('4. a\n5. ');
    });

    it("holds a work item shape to the item's id and its size, under tldraw and under Islestone (4.2c)", () => {
        const bad = [
            { ...WORK_ITEM, props: { ...WORK_ITEM.props, workItemId: '' } },
            { ...WORK_ITEM, props: { ...WORK_ITEM.props, workItemId: 'ISL-1 <b>' } },
            { ...WORK_ITEM, props: { ...WORK_ITEM.props, workItemId: 'x'.repeat(65) } },
            { ...WORK_ITEM, props: { ...WORK_ITEM.props, w: 0 } },
            { ...WORK_ITEM, props: { workItemId: WORK_ITEM.props.workItemId, w: 240 } },
            { ...WORK_ITEM, props: { ...WORK_ITEM.props, title: 'a cached title' } },
        ];
        for (const record of bad) {
            expect(() => tlValidate(record)).toThrow();
            expect(parseCanvasRecord(record)).toEqual({ ok: false, reason: 'invalid' });
        }
        expect(WORK_ITEM_SHAPE_PROPS.workItemId.validate('cmitem1')).toBe('cmitem1');
        expect(() => WORK_ITEM_SHAPE_PROPS.h.validate(-1)).toThrow('Expected a height');
    });

    it('refuses non-finite and out-of-bounds numbers', () => {
        for (const x of [Number.NaN, Number.POSITIVE_INFINITY, 1e9]) expect(parseCanvasRecord({ ...TEXT, x })).toMatchObject({ ok: false });
        expect(parseCanvasRecord({ ...GEO, props: { ...GEO.props, w: 0 } })).toMatchObject({ ok: false });
        expect(parseCanvasRecord({ ...TEXT, opacity: 2 })).toMatchObject({ ok: false });
    });

    it('caps a shape text at 2,000 characters (decision 389)', () => {
        const at = 'x'.repeat(CANVAS_LIMITS.textPerShape);
        expect(parseCanvasRecord({ ...NOTE, props: { ...NOTE.props, richText: richText(at) } })).toMatchObject({ ok: true });
        expect(parseCanvasRecord({ ...NOTE, props: { ...NOTE.props, richText: richText(`${at}x`) } })).toMatchObject({ ok: false });
        expect(parseCanvasRecord({ ...FRAME, props: { ...FRAME.props, name: `${at}x` } })).toMatchObject({ ok: false });
    });

    it('refuses meta and a malformed id', () => {
        expect(parseCanvasRecord({ ...TEXT, meta: { note: 'x' } })).toMatchObject({ ok: false });
        expect(parseCanvasRecord({ ...TEXT, id: 'shape:<script>' })).toMatchObject({ ok: false });
        expect(parseCanvasRecord({ ...TEXT, id: 'page:text1' })).toMatchObject({ ok: false });
    });

    it('reads each shape kind\'s text', () => {
        const texts = Object.fromEntries(SHAPES.map((s) => [s.type, shapeText(parseCanvasRecord(s).ok ? (s as unknown as CanvasShapeRecord) : (null as never))]));
        expect(texts).toEqual({ text: 'Hello', note: 'A sticky', geo: 'Box', frame: 'Plan', arrow: ARROW.props.text, draw: '', line: '', workItem: '', image: '' });
    });

    it('reads tldraw 3.15.6\'s serialised store schema and spells it one way', () => {
        const serialized = tl.serialize();
        const parsed = TldrawStoreSchemaSchema.parse(serialized);
        const reordered = { ...parsed, sequences: Object.fromEntries(Object.entries(parsed.sequences).reverse()) };
        expect(tldrawSchemaKey(reordered)).toBe(tldrawSchemaKey(parsed));
        expect(tldrawSchemaKey({ ...parsed, sequences: { ...parsed.sequences, 'com.tldraw.shape.geo': 99 } })).not.toBe(tldrawSchemaKey(parsed));
    });
});
