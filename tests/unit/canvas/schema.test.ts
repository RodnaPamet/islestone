/**
 * The canvas schema (sub-phase 4.2b; decisions 387 to 389): Islestone's
 * allowlist and tldraw 3.15.6's own validators accept the same records, and
 * Islestone's refuses what a forged client could send.
 */
import { createTLSchema, defaultBindingSchemas, defaultShapeSchemas } from '@tldraw/tlschema';

import {
    CANVAS_LIMITS,
    CANVAS_SHAPE_TYPES,
    isAllowedCanvasUrl,
    parseCanvasRecord,
    shapeText,
    tldrawSchemaKey,
    TldrawStoreSchemaSchema,
    type CanvasShapeRecord,
} from '@/lib/canvas/schema';
import { ALL_RECORDS, ARROW, BINDING_START, FRAME, GEO, NOTE, richText, SHAPES, TEXT } from '../../fixtures/canvas/records';

const tl = createTLSchema({ shapes: defaultShapeSchemas, bindings: defaultBindingSchemas });
const tlValidate = (record: { typeName: string }) => (tl.types as unknown as Record<string, { validate(r: unknown): unknown }>)[record.typeName]!.validate(record);

describe('the canvas schema', () => {
    it.each(ALL_RECORDS.map((r) => [r.id, r] as const))('%s is valid under tldraw and under Islestone', (_id, record) => {
        expect(() => tlValidate(record)).not.toThrow();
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
        expect(parseCanvasRecord({ ...GEO, type: 'image' })).toEqual({ ok: false, reason: 'type' });
        expect(parseCanvasRecord({ ...GEO, type: 'embed' })).toEqual({ ok: false, reason: 'type' });
        expect(parseCanvasRecord({ id: 'asset:a', typeName: 'asset', type: 'image' })).toEqual({ ok: false, reason: 'type' });
        expect(parseCanvasRecord({ id: 'instance_presence:x', typeName: 'instance_presence' })).toEqual({ ok: false, reason: 'type' });
        expect(parseCanvasRecord({ ...BINDING_START, type: 'custom' })).toEqual({ ok: false, reason: 'type' });
        expect(parseCanvasRecord(null)).toEqual({ ok: false, reason: 'invalid' });
        expect(parseCanvasRecord([TEXT])).toEqual({ ok: false, reason: 'invalid' });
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
        expect(parseCanvasRecord(withDoc({ type: 'doc', content: [{ type: 'bulletList', content: [] }] }))).toMatchObject({ ok: false });
        expect(parseCanvasRecord(withDoc({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'strike' }] }] }] }))).toMatchObject({ ok: false });
        expect(parseCanvasRecord(withDoc({ type: 'doc', content: [{ type: 'paragraph', attrs: { dir: 'auto' }, content: [{ type: 'text', text: 'a' }, { type: 'hardBreak' }, { type: 'text', text: 'b', marks: [{ type: 'bold' }, { type: 'highlight' }] }] }] }))).toMatchObject({ ok: true });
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
        expect(texts).toEqual({ text: 'Hello', note: 'A sticky', geo: 'Box', frame: 'Plan', arrow: ARROW.props.text, draw: '', line: '' });
    });

    it('reads tldraw 3.15.6\'s serialised store schema and spells it one way', () => {
        const serialized = tl.serialize();
        const parsed = TldrawStoreSchemaSchema.parse(serialized);
        const reordered = { ...parsed, sequences: Object.fromEntries(Object.entries(parsed.sequences).reverse()) };
        expect(tldrawSchemaKey(reordered)).toBe(tldrawSchemaKey(parsed));
        expect(tldrawSchemaKey({ ...parsed, sequences: { ...parsed.sequences, 'com.tldraw.shape.geo': 99 } })).not.toBe(tldrawSchemaKey(parsed));
    });
});
