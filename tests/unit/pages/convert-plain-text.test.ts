/**
 * The plain-text converter (sub-phase 4.1g; owner decisions 340, 370, 372 and
 * 374; `src/lib/pages/convert-plain-text.ts`).
 *
 * Its properties: the projection of the document is the normalised text; the
 * projection converts again to the same document; the document passes the
 * validator unchanged; only the lines are read (no Markdown, decision 370);
 * a token is a mention only where the allowance names the person.
 */
import fc from 'fast-check';

import { MAX_MENTIONS_PER_TEXT } from '@/app-layer/domain/mention';
import { EVERY_TOKEN, NO_MENTIONS, normaliseItemPlainText, plainTextToItemText } from '@/lib/pages/convert-plain-text';
import { itemTextPlainText, type ItemTextDocument } from '@/lib/pages/item-text';
import { CONVERTED_ITEM_TEXT_LIMITS, sanitizePlainText, sanitizeRichTextDocument } from '@/lib/security/sanitize';

const doc = (...content: ItemTextDocument['content']): ItemTextDocument => ({ type: 'doc', content });
const p = (...content: NonNullable<ItemTextDocument['content'][number]['content']>) => ({ type: 'paragraph', content });
const t = (text: string) => ({ type: 'text', text });

/** Text of lines, blank lines, spaces, Markdown-looking characters, tokens and keys. */
const lineText = fc
    .array(
        fc.oneof(
            fc.constantFrom('', ' ', '  indented', 'Plan *bold* _x_ `code` # head', 'see ISL-12', '<@u-bob>', '<@agent:a>', 'trailing  ', '\t', 'Ünïcødé — ok', '1. one', '- dash'),
            fc.string({ maxLength: 20 }).filter((s) => !s.includes('<') && !s.includes('&')),
        ),
        { maxLength: 12 },
    )
    .chain((lines) => fc.constantFrom('\n', '\r\n', '\r').map((nl) => lines.join(nl)));

describe('plainTextToItemText (4.1g)', () => {
    it('reads lines only: a blank line is a paragraph, a newline a hard break', () => {
        expect(plainTextToItemText('One\ntwo\n\n\n\nThree')).toEqual(
            doc(p(t('One'), { type: 'hardBreak' }, t('two')), p(t('Three'))),
        );
    });

    it('reads no Markdown (decision 370): the characters stay what they were', () => {
        const text = '# Not a heading\n*not bold* _not italic_ `not code`\n- not a list';
        const d = plainTextToItemText(text)!;
        expect(itemTextPlainText(d)).toBe(text);
        expect(JSON.stringify(d)).not.toMatch(/"type":"(heading|bulletList|codeBlock)"|"marks"/);
    });

    it('turns nothing into null', () => {
        expect(plainTextToItemText('')).toBeNull();
        expect(plainTextToItemText('  \n\n \r\n ')).toBeNull();
        expect(plainTextToItemText(null)).toBeNull();
    });

    it('makes a token a mention only where the allowance names the person', () => {
        const text = 'Ask <@u-bob> and <@u-eve>';
        expect(plainTextToItemText(text, NO_MENTIONS)).toEqual(doc(p(t(text))));
        expect(plainTextToItemText(text, (id) => id === 'u-bob')).toEqual(
            doc(p(t('Ask '), { type: 'personMention', attrs: { id: 'u-bob' } }, t(' and <@u-eve>'))),
        );
        expect(plainTextToItemText(text, EVERY_TOKEN)).toEqual(
            doc(p(t('Ask '), { type: 'personMention', attrs: { id: 'u-bob' } }, t(' and '), { type: 'personMention', attrs: { id: 'u-eve' } })),
        );
    });

    it('never makes an agent token a mention (6.3) and names at most MAX_MENTIONS_PER_TEXT people', () => {
        expect(plainTextToItemText('<@agent:a1>', EVERY_TOKEN)).toEqual(doc(p(t('<@agent:a1>'))));
        const ids = Array.from({ length: MAX_MENTIONS_PER_TEXT + 3 }, (_, i) => `u-${i}`);
        const d = plainTextToItemText(ids.map((id) => `<@${id}>`).join(' '), EVERY_TOKEN)!;
        const named = JSON.stringify(d).match(/"personMention"/g) ?? [];
        expect(named).toHaveLength(MAX_MENTIONS_PER_TEXT);
        // The extra tokens stay their characters.
        expect(itemTextPlainText(d)).toContain(`<@u-${MAX_MENTIONS_PER_TEXT}>`);
    });

    it('sanitises the text as the usecases do', () => {
        const d = plainTextToItemText('<script>alert(1)</script>Hi <b>there</b>')!;
        expect(itemTextPlainText(d)).toBe(sanitizePlainText('<script>alert(1)</script>Hi <b>there</b>'));
        expect(JSON.stringify(d)).not.toContain('<script');
    });

    it('converts the largest accepted description under the converted caps', () => {
        // One character a line: the worst structure for a 100,000-character text.
        const text = 'a\n'.repeat(50_000).slice(0, 100_000);
        const d = plainTextToItemText(text);
        expect(d).not.toBeNull();
        expect(sanitizeRichTextDocument(d, CONVERTED_ITEM_TEXT_LIMITS).ok).toBe(true);
    });

    describe('properties', () => {
        it('the projection is the normalised (sanitised) text', () => {
            fc.assert(
                fc.property(lineText, (text) => {
                    const d = plainTextToItemText(text, EVERY_TOKEN);
                    const normal = normaliseItemPlainText(sanitizePlainText(text));
                    if (normal.trim() === '') return d === null;
                    return d !== null && itemTextPlainText(d) === normal;
                }),
            );
        });

        it('converting the projection again gives the same document', () => {
            fc.assert(
                fc.property(lineText, (text) => {
                    const d = plainTextToItemText(text, EVERY_TOKEN);
                    if (d === null) return true;
                    expect(plainTextToItemText(itemTextPlainText(d), EVERY_TOKEN)).toEqual(d);
                    return true;
                }),
            );
        });

        it('the document passes the validator unchanged', () => {
            fc.assert(
                fc.property(lineText, (text) => {
                    const d = plainTextToItemText(text, EVERY_TOKEN);
                    if (d === null) return true;
                    const r = sanitizeRichTextDocument(d, CONVERTED_ITEM_TEXT_LIMITS);
                    expect(r.ok && r.document).toEqual(d);
                    return true;
                }),
            );
        });

        it('normalisation is idempotent', () => {
            fc.assert(fc.property(lineText, (text) => normaliseItemPlainText(normaliseItemPlainText(text)) === normaliseItemPlainText(text)));
        });
    });
});
