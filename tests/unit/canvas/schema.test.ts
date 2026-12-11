/**
 * The canvas schema (sub-phase 4.2b; decisions 387 to 389): Islestone's
 * allowlist and tldraw 3.15.6's own validators accept the same records, and
 * Islestone's refuses what a forged client could send.
 */
import { createRequire } from 'node:module';
import path from 'node:path';

import { createTLSchema, defaultBindingSchemas, defaultShapeSchemas } from '@tldraw/tlschema';

import {
    CONDUCTOR_SHAPE_PROPS,
    CONDUCTOR_SHAPE_TYPE,
    ELECTRICAL_SHAPE_PROPS,
    ELECTRICAL_SHAPE_TYPE,
    TERMINAL_BINDING_PROPS,
    TERMINAL_BINDING_TYPE,
    TITLE_BLOCK_SHAPE_PROPS,
    TITLE_BLOCK_SHAPE_TYPE,
} from '@/lib/electrical/spec';
import { ARRAY_LAYOUT_SHAPE_PROPS, ARRAY_LAYOUT_SHAPE_TYPE } from '@/lib/electrical/array-layout-spec';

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
    CONDUCTOR,
    DOCUMENT,
    ELECTRICAL_RECORDS,
    TITLE_BLOCK,
    ARRAY_LAYOUT,
    EVERY_SHAPE,
    FRAME,
    GEO,
    IMAGE,
    IMAGE_ATTACHMENT_ID,
    LISTS_NOTE,
    LISTS_PLAIN_TEXT,
    LISTS_RICH_TEXT,
    MULTI_LINE_RECORDS,
    NOTE,
    INVERTER,
    PV_STRING,
    richText,
    SHAPES,
    TERMINAL_END,
    TERMINAL_START,
    TEXT,
    WORK_ITEM,
} from '../../fixtures/canvas/records';

// The editor registers the work item shape (4.2c), the electrical shapes and binding (4.6a), the title block (4.6d) and the array layout (4.6e) with tldraw beside its own.
const tl = createTLSchema({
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
    it.each([...ALL_RECORDS, ...[...ELECTRICAL_RECORDS, ...MULTI_LINE_RECORDS].filter((r, i, all) => !(ALL_RECORDS as readonly unknown[]).includes(r) && all.findIndex((o) => o.id === r.id) === i)].map((r) => [r.id, r] as const))('%s is valid under tldraw and under Islestone', (_id, record) => {
        // tldraw's store holds an asset's `src` in its own `asset:` form (4.4c); the document holds Islestone's.
        expect(() => tlValidate(canvasRecordForStore(record))).not.toThrow();
        expect(parseCanvasRecord(record)).toMatchObject({ ok: true });
    });

    it('holds a fixture for every shape kind it knows', () => {
        expect([...new Set(EVERY_SHAPE.map((s) => s.type))].sort()).toEqual([...CANVAS_SHAPE_TYPES].sort());
    });

    it('names each kind tldraw validates with the same props (an extra prop is refused by both)', () => {
        for (const shape of EVERY_SHAPE) {
            const extra = { ...shape, props: { ...shape.props, extra: 1 } };
            expect(() => tlValidate(extra)).toThrow();
            expect(parseCanvasRecord(extra)).toEqual({ ok: false, reason: 'invalid' });
        }
    });

    it("holds an electrical design's design basis in the document's meta, strict and bounded (4.6c), and tldraw takes it", () => {
        const withMeta = (meta: unknown) => ({ ...DOCUMENT, meta });
        const basis = { minDesignTempC: -15, maxCellTempC: 70, voltageDropLimitDcPct: 1, voltageDropLimitAcPct: 3 };
        expect(parseCanvasRecord(withMeta({ designBasis: basis }))).toMatchObject({ ok: true });
        expect(() => tlValidate(withMeta({ designBasis: basis }))).not.toThrow();
        expect(parseCanvasRecord(withMeta({ designBasis: {} }))).toMatchObject({ ok: true });
        expect(parseCanvasRecord(withMeta({ designBasis: { minDesignTempC: -61 } }))).toEqual({ ok: false, reason: 'invalid' });
        expect(parseCanvasRecord(withMeta({ designBasis: { voltageDropLimitAcPct: 0 } }))).toEqual({ ok: false, reason: 'invalid' });
        expect(parseCanvasRecord(withMeta({ designBasis: { minDesignTempC: '-10' } }))).toEqual({ ok: false, reason: 'invalid' });
        expect(parseCanvasRecord(withMeta({ designBasis: { windSpeed: 30 } }))).toEqual({ ok: false, reason: 'invalid' });
        expect(parseCanvasRecord(withMeta({ other: 1 }))).toEqual({ ok: false, reason: 'invalid' });
    });

    it("holds the drawing's line style beside the design basis (4.6h): single-line or multi-line, nothing else, and tldraw takes it", () => {
        const withMeta = (meta: unknown) => ({ ...DOCUMENT, meta });
        for (const lineStyle of ['singleLine', 'multiLine']) {
            expect(parseCanvasRecord(withMeta({ lineStyle, designBasis: { minDesignTempC: -15 } }))).toMatchObject({ ok: true });
            expect(() => tlValidate(withMeta({ lineStyle }))).not.toThrow();
        }
        for (const bad of ['threeLine', 'MULTI_LINE', '', 1, null, { style: 'multiLine' }]) {
            expect(parseCanvasRecord(withMeta({ lineStyle: bad }))).toEqual({ ok: false, reason: 'invalid' });
        }
    });

    it("takes a terminal binding naming a core (4.6h: `<terminal>.<core>`) on both sides, and refuses another suffix", () => {
        for (const terminalId of ['dc.plus', 'dc.minus', 'ac.l', 'ac.n', 'ac.l1', 'ac.l2', 'ac.l3', 'in-1.n']) {
            const binding = { ...TERMINAL_START, props: { end: 'start', terminalId } };
            expect(parseCanvasRecord(binding)).toMatchObject({ ok: true });
            expect(() => tlValidate(binding)).not.toThrow();
        }
        for (const terminalId of ['dc.pe', 'dc.plus.minus', 'dc.', '.plus', 'dc.L1', 'dc.l4', `${'x'.repeat(33)}.plus`]) {
            const binding = { ...TERMINAL_START, props: { end: 'start', terminalId } };
            expect({ terminalId, got: parseCanvasRecord(binding) }).toEqual({ terminalId, got: { ok: false, reason: 'invalid' } });
            expect(() => tlValidate(binding)).toThrow();
        }
    });

    it("holds the bill of materials' conductor margin beside the design basis (4.6d), strict and bounded, and tldraw takes it", () => {
        const withMeta = (meta: unknown) => ({ ...DOCUMENT, meta });
        const both = { designBasis: { minDesignTempC: -15 }, billOfMaterials: { conductorMarginPct: 10 } };
        expect(parseCanvasRecord(withMeta(both))).toMatchObject({ ok: true });
        expect(() => tlValidate(withMeta(both))).not.toThrow();
        expect(parseCanvasRecord(withMeta({ billOfMaterials: {} }))).toMatchObject({ ok: true });
        for (const bad of [{ conductorMarginPct: -1 }, { conductorMarginPct: 101 }, { conductorMarginPct: '5' }, { price: 3 }]) {
            expect(parseCanvasRecord(withMeta({ billOfMaterials: bad }))).toEqual({ ok: false, reason: 'invalid' });
        }
    });

    it("holds the drawing's scale beside the design basis and the margin (4.6e), strict and bounded, and tldraw takes it", () => {
        const withMeta = (meta: unknown) => ({ ...DOCUMENT, meta });
        const all = { designBasis: { minDesignTempC: -15 }, billOfMaterials: { conductorMarginPct: 10 }, scale: { unitsPerMetre: 42.5 } };
        expect(parseCanvasRecord(withMeta(all))).toMatchObject({ ok: true });
        expect(() => tlValidate(withMeta(all))).not.toThrow();
        expect(parseCanvasRecord(withMeta({ scale: {} }))).toMatchObject({ ok: true });
        for (const bad of [{ unitsPerMetre: 0 }, { unitsPerMetre: 0.001 }, { unitsPerMetre: 10_001 }, { unitsPerMetre: '40' }, { metres: 3 }]) {
            expect(parseCanvasRecord(withMeta({ scale: bad }))).toEqual({ ok: false, reason: 'invalid' });
        }
    });

    it('holds an array layout to a whole grid on both sides (4.6e, decision 414)', () => {
        expect(parseCanvasRecord(ARRAY_LAYOUT)).toMatchObject({ ok: true });
        expect(shapeText(ARRAY_LAYOUT as unknown as CanvasShapeRecord)).toBe('Roof A');
        const p = ARRAY_LAYOUT.props;
        // Islestone refuses each; tldraw, key by key, refuses what one prop shows alone.
        const zodOnly = [
            { ...ARRAY_LAYOUT, props: { ...p, cells: [1, 1, 1, 0, 0] } },
            { ...ARRAY_LAYOUT, props: { ...p, cells: [1, 1, 2, 0, 0, 0] } },
            { ...ARRAY_LAYOUT, props: { ...p, strings: ['shape:pv1', 'shape:pv1'] } },
            { ...ARRAY_LAYOUT, props: { ...p, rows: 50, columns: 50, cells: new Array(2_500).fill(0) } },
            { ...ARRAY_LAYOUT, props: { ...p, symbol: 'pv-string' } },
        ];
        const both = [
            { ...ARRAY_LAYOUT, props: { ...p, rows: 0 } },
            { ...ARRAY_LAYOUT, props: { ...p, columns: 101 } },
            { ...ARRAY_LAYOUT, props: { ...p, orientation: 'diagonal' } },
            { ...ARRAY_LAYOUT, props: { ...p, strings: ['PV1'] } },
            { ...ARRAY_LAYOUT, props: { ...p, cells: [1, 1, 1, 0, 0, -1] } },
            { ...ARRAY_LAYOUT, props: { ...p, tiltDeg: 91 } },
            { ...ARRAY_LAYOUT, props: { ...p, columnGapMm: -1 } },
            { ...ARRAY_LAYOUT, props: { ...p, w: 0 } },
            { ...ARRAY_LAYOUT, props: { ...p, designation: 'x'.repeat(121) } },
        ];
        for (const record of [...zodOnly, ...both]) expect(parseCanvasRecord(record)).toEqual({ ok: false, reason: 'invalid' });
        for (const record of both) expect(() => tlValidate(record)).toThrow();
        // No value is required to draw: the grid and its size alone.
        const bare = { ...ARRAY_LAYOUT, props: { designation: '', rows: 1, columns: 1, orientation: 'landscape', strings: [], cells: [0], w: 64, h: 40 } };
        expect(parseCanvasRecord(bare)).toMatchObject({ ok: true });
        expect(() => tlValidate(bare)).not.toThrow();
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

    it("holds an electrical symbol to its own symbol's fields, each in its bounds, on both sides (4.6a)", () => {
        const bad = [
            // A field the inverter does not have (a module's), and one no symbol has.
            { ...INVERTER, props: { ...INVERTER.props, vocV: 49 } },
            { ...INVERTER, props: { ...INVERTER.props, colour: 'red' } },
            // Out of bounds: 33 MPPT inputs, a negative power, an unknown AC system.
            { ...INVERTER, props: { ...INVERTER.props, mpptInputs: 33 } },
            { ...INVERTER, props: { ...INVERTER.props, ratedAcPowerKw: -1 } },
            { ...INVERTER, props: { ...INVERTER.props, acConnection: 'AC2' } },
            { ...INVERTER, props: { ...INVERTER.props, mpptInputs: 1.5 } },
            { ...PV_STRING, props: { ...PV_STRING.props, symbol: 'transformer' } },
            { ...PV_STRING, props: { ...PV_STRING.props, designation: 'x'.repeat(121) } },
        ];
        // Islestone refuses each; tldraw refuses what a key-by-key validator can see (the Zod side is the one that knows which symbol holds which field).
        for (const record of bad) expect({ props: record.props, got: parseCanvasRecord(record) }).toEqual({ props: record.props, got: { ok: false, reason: 'invalid' } });
        for (const record of bad.slice(1)) expect(() => tlValidate(record)).toThrow();
        expect(parseCanvasRecord({ ...INVERTER, props: { symbol: 'inverter', designation: '' } })).toMatchObject({ ok: true });
    });

    it('takes an equipment library id on a symbol a library kind is picked onto, and on no other symbol (4.6b, decision 413)', () => {
        for (const record of [
            { ...INVERTER, props: { ...INVERTER.props, equipmentId: 'clx0abc123' } },
            { ...PV_STRING, props: { ...PV_STRING.props, equipmentId: 'clx0abc123' } },
        ]) {
            expect(parseCanvasRecord(record)).toMatchObject({ ok: true });
            expect(() => tlValidate(record)).not.toThrow();
        }
        // A fuse has no kind: Islestone refuses the id there (tldraw's key-by-key validator cannot tell).
        const fuse = { ...INVERTER, id: 'shape:f1', props: { symbol: 'fuse', designation: 'F1', equipmentId: 'clx0abc123' } };
        expect(parseCanvasRecord(fuse)).toEqual({ ok: false, reason: 'invalid' });
        // A malformed id is refused on both sides.
        for (const equipmentId of ['', 'has space', 'x'.repeat(65), 7]) {
            const record = { ...INVERTER, props: { ...INVERTER.props, equipmentId } };
            expect(parseCanvasRecord(record)).toEqual({ ok: false, reason: 'invalid' });
            expect(() => tlValidate(record)).toThrow();
        }
    });

    it('takes a linked work item id on any symbol, by its id alone (4.6d, decision 409)', () => {
        for (const record of [INVERTER, { ...PV_STRING, props: { ...PV_STRING.props, workItemId: 'cmabc' } }, { ...INVERTER, id: 'shape:f1', props: { symbol: 'fuse', designation: 'F1', workItemId: 'cmabc' } }]) {
            expect(parseCanvasRecord(record)).toMatchObject({ ok: true });
            expect(() => tlValidate(record)).not.toThrow();
        }
        for (const workItemId of ['', 'ISL-1 <b>', 'x'.repeat(65), 7]) {
            const record = { ...INVERTER, props: { ...INVERTER.props, workItemId } };
            expect(parseCanvasRecord(record)).toEqual({ ok: false, reason: 'invalid' });
            expect(() => tlValidate(record)).toThrow();
        }
    });

    it('holds a title block to its five texts and a calendar date on both sides (4.6d)', () => {
        expect(parseCanvasRecord(TITLE_BLOCK)).toMatchObject({ ok: true });
        expect(parseCanvasRecord({ ...TITLE_BLOCK, props: { ...TITLE_BLOCK.props, date: '' } })).toMatchObject({ ok: true });
        const bad = [
            { ...TITLE_BLOCK, props: { ...TITLE_BLOCK.props, date: '2026-02-30' } },
            { ...TITLE_BLOCK, props: { ...TITLE_BLOCK.props, date: '1 March' } },
            { ...TITLE_BLOCK, props: { ...TITLE_BLOCK.props, project: 'x'.repeat(121) } },
            { ...TITLE_BLOCK, props: { ...TITLE_BLOCK.props, logo: 'x' } },
            { ...TITLE_BLOCK, props: { project: 'Only' } },
        ];
        for (const record of bad) expect(parseCanvasRecord(record)).toEqual({ ok: false, reason: 'invalid' });
        for (const record of bad.slice(1)) expect(() => tlValidate(record)).toThrow();
        expect(shapeText(TITLE_BLOCK as unknown as CanvasShapeRecord)).toBe('House roof Sofia B');
    });

    it('holds a conductor and a terminal binding to their props on both sides (4.6a)', () => {
        const bad = [
            { ...CONDUCTOR, props: { ...CONDUCTOR.props, crossSectionMm2: '7' } },
            { ...CONDUCTOR, props: { ...CONDUCTOR.props, route: 'curved' } },
            { ...CONDUCTOR, props: { ...CONDUCTOR.props, end: { x: 0, y: 1e9 } } },
            { ...CONDUCTOR, props: { ...CONDUCTOR.props, lengthM: 10_001 } },
        ];
        for (const record of bad) {
            expect(() => tlValidate(record)).toThrow();
            expect(parseCanvasRecord(record)).toEqual({ ok: false, reason: 'invalid' });
        }
        for (const binding of [
            { ...TERMINAL_START, props: { end: 'middle', terminalId: 'dc' } },
            { ...TERMINAL_START, props: { end: 'start', terminalId: 'DC <b>' } },
            { ...TERMINAL_START, props: { end: 'start', terminalId: 'dc', extra: 1 } },
        ]) {
            expect(() => tlValidate(binding)).toThrow();
            expect(parseCanvasRecord(binding)).toEqual({ ok: false, reason: 'invalid' });
        }
        expect(parseCanvasRecord(TERMINAL_END)).toMatchObject({ ok: true });
    });

    it("reads an electrical shape's text: its designation and model (4.6a)", () => {
        expect(shapeText(PV_STRING as unknown as CanvasShapeRecord)).toBe('PV1');
        expect(shapeText(CONDUCTOR as unknown as CanvasShapeRecord)).toBe('W1');
    });

    it('reads tldraw 3.15.6\'s serialised store schema and spells it one way', () => {
        const serialized = tl.serialize();
        const parsed = TldrawStoreSchemaSchema.parse(serialized);
        const reordered = { ...parsed, sequences: Object.fromEntries(Object.entries(parsed.sequences).reverse()) };
        expect(tldrawSchemaKey(reordered)).toBe(tldrawSchemaKey(parsed));
        expect(tldrawSchemaKey({ ...parsed, sequences: { ...parsed.sequences, 'com.tldraw.shape.geo': 99 } })).not.toBe(tldrawSchemaKey(parsed));
    });
});
