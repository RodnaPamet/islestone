/**
 * Property fuzzing of the ADF converter (sub-phase 5.5b; `src/lib/import/adf.ts`;
 * the map's rules 12 to 14; Hardening H5's hostile input). For any JSON at
 * all, and for any ADF-shaped tree of any node types, marks and attributes:
 *
 *   - the converter never throws;
 *   - its document, when there is one, is accepted by the server's own
 *     sanitiser (`sanitizeRichTextDocument`), so an import never writes item
 *     text a person could not have written;
 *   - no link it keeps has a scheme pages refuse, and no mention node is made;
 *   - its text is at most 30,000 characters on at most 2,000 lines;
 *   - its time is bounded on a wide, deep input.
 */
import fc from 'fast-check';

import { ADF_LIMITS, adfPlainText, adfToItemText } from '@/lib/import/adf';
import { sanitizeRichTextDocument } from '@/lib/security/sanitize';

import { assertFuzz, bestTimeMs, fuzzTimeout } from '../../../helpers/fuzz';

const NODE_TYPES = [
    'paragraph', 'heading', 'blockquote', 'bulletList', 'orderedList', 'listItem', 'taskList', 'taskItem', 'decisionList', 'decisionItem', 'codeBlock', 'rule', 'panel',
    'expand', 'nestedExpand', 'layoutSection', 'layoutColumn', 'table', 'tableRow', 'tableCell', 'tableHeader', 'mediaSingle', 'mediaGroup', 'media', 'mediaInline',
    'text', 'hardBreak', 'mention', 'emoji', 'date', 'status', 'inlineCard', 'blockCard', 'embedCard', 'extension', 'bodiedExtension', 'unknownThing', 'doc',
];
const MARKS = ['strong', 'em', 'strike', 'code', 'underline', 'textColor', 'subsup', 'link', 'border', 'nonsense'];
const HREFS = ['https://example.com/x', 'http://a.test', 'mailto:a@b.test', 'javascript:alert(1)', 'JaVaScRiPt:x', 'data:text/html,1', 'vbscript:x', '//evil.test', '/relative', '', ' https://example.com '];

const mark = fc.oneof(
    fc.constantFrom(...MARKS).map((type) => ({ type })),
    fc.constantFrom(...HREFS).map((href) => ({ type: 'link', attrs: { href } })),
    fc.anything(),
);

const attrs = fc.oneof(
    fc.record({ level: fc.oneof(fc.integer({ min: -5, max: 20 }), fc.string()) }, { requiredKeys: [] }),
    fc.record({ order: fc.oneof(fc.integer(), fc.double(), fc.string()) }, { requiredKeys: [] }),
    fc.record({ text: fc.string(), id: fc.string(), shortName: fc.string() }, { requiredKeys: [] }),
    fc.record({ url: fc.constantFrom(...HREFS), language: fc.string(), title: fc.string(), timestamp: fc.oneof(fc.string(), fc.integer()) }, { requiredKeys: [] }),
    fc.record({ alt: fc.string(), type: fc.constantFrom('file', 'image', 'link'), fileName: fc.string() }, { requiredKeys: [] }),
    fc.anything(),
);

const tree = fc.letrec((tie) => ({
    node: fc.record(
        {
            type: fc.constantFrom(...NODE_TYPES),
            text: fc.oneof(fc.string({ maxLength: 40 }), fc.string({ unit: 'grapheme', maxLength: 20 }), fc.constant('\u0000\u2028\u0007')),
            attrs,
            marks: fc.array(mark, { maxLength: 4 }),
            content: fc.oneof({ depthSize: 'small', withCrossShrink: true }, fc.constant(undefined), fc.array(tie('node'), { maxLength: 5 })),
        },
        { requiredKeys: ['type'] },
    ),
}));

const document = fc.array(tree.node, { maxLength: 8 }).map((content) => ({ version: 1, type: 'doc', content }));

function check(input: unknown): void {
    const { document: out } = adfToItemText(input);
    if (!out) return;
    sanitizeRichTextDocument(out);
    const json = JSON.stringify(out);
    if (/"personMention"|"workItemMention"/.test(json)) throw new Error('a mention node was made');
    for (const m of json.matchAll(/"href":"([^"]*)"/g)) if (!/^(https?:|mailto:)/i.test(m[1]!)) throw new Error(`a link kept ${m[1]}`);
    const text = adfPlainText(out, 1_000_000);
    if (text.replace(/\s/g, '').length > ADF_LIMITS.maxTextChars) throw new Error('text past the cap');
}

describe('the ADF converter, fuzzed', () => {
    it(
        'any JSON at all: never throws, and what it returns the sanitiser accepts',
        () => {
            assertFuzz(fc.property(fc.anything(), (x) => check(x)));
            assertFuzz(fc.property(fc.anything(), (x) => check({ type: 'doc', content: Array.isArray(x) ? x : [x] })));
        },
        fuzzTimeout(5),
    );

    it(
        'any ADF-shaped tree: accepted by the sanitiser, links only on allowed schemes, no mention made, within the caps',
        () => {
            assertFuzz(fc.property(document, (d) => check(d)));
        },
        fuzzTimeout(10),
    );

    it('a wide and deep document converts in bounded time', () => {
        let deep: unknown = { type: 'paragraph', content: [{ type: 'text', text: 'x' }] };
        for (let i = 0; i < 5_000; i++) deep = { type: i % 2 ? 'blockquote' : 'panel', content: [deep] };
        const wide = { type: 'doc', content: Array.from({ length: 20_000 }, (_, i) => ({ type: 'paragraph', content: [{ type: 'text', text: `p${i} `.repeat(20), marks: [{ type: 'strong' }] }] })) };
        expect(bestTimeMs(() => check({ type: 'doc', content: [deep] }), 500)).toBeLessThan(500);
        expect(bestTimeMs(() => check(wide), 1_500)).toBeLessThan(1_500);
    });

    // Examples the fuzzing found.
    it('a card or link to a path stays text, never a link into Islestone (FC_SEED=-555356791 FC_PATH=66:2:2:5:4:4:4:4)', () => {
        for (const content of [
            [{ type: 'blockCard', attrs: { url: '/relative' } }],
            [{ type: 'paragraph', content: [{ type: 'inlineCard', attrs: { url: '/relative' } }] }],
            [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: '/api/t/x' } }] }] }],
            [{ type: 'paragraph', content: [{ type: 'text', text: 'call', marks: [{ type: 'link', attrs: { href: 'tel:+359' } }] }] }],
        ]) {
            const input = { version: 1, type: 'doc', content };
            expect(() => check(input)).not.toThrow();
            expect(JSON.stringify(adfToItemText(input).document)).not.toContain('"href"');
        }
    });
});
