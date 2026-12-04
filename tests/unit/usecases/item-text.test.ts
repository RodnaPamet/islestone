/**
 * Item text on the server (sub-phase 4.1g; owner decisions 368 to 374;
 * `src/app-layer/usecases/item-text.ts`): the two doors, a request's text and a
 * stored row's.
 */
import { EVERY_TOKEN, itemTextFromInput, itemTextFromStored, NO_MENTIONS, storedItemTextIsCurrent, tokenAllowance } from '@/app-layer/usecases/item-text';
import { ValidationError } from '@/lib/errors/types';
import { plainTextToItemText } from '@/lib/pages/convert-plain-text';
import { itemTextPlainText, type ItemTextDocument } from '@/lib/pages/item-text';

const doc = (...content: ItemTextDocument['content']): ItemTextDocument => ({ type: 'doc', content });
const para = (...content: unknown[]) => ({ type: 'paragraph', content }) as ItemTextDocument['content'][number];
const t = (text: string) => ({ type: 'text', text });
const bob = { type: 'personMention', attrs: { id: 'u-bob' } };

function refusal(raw: unknown): { reason: string; path: string; problem: string } {
    try {
        itemTextFromInput(raw, { field: 'description' });
    } catch (e) {
        expect(e).toBeInstanceOf(ValidationError);
        return (e as ValidationError & { details: { reason: string; path: string; problem: string } }).details;
    }
    throw new Error('not refused');
}

describe('itemTextFromInput (4.1g)', () => {
    it('takes a document: its JSON, its projection and the people its nodes name', () => {
        const text = itemTextFromInput(doc(para(t('Over to '), bob)), { field: 'description' })!;
        expect(text.plainText).toBe('Over to <@u-bob>');
        expect(JSON.parse(text.json)).toEqual(text.document);
        expect(text.mentionIds).toEqual(['u-bob']);
    });

    it("takes a plain string for good (decision 372): a person's tokens name people, a machine's none (decision 374)", () => {
        const person = itemTextFromInput('Ask <@u-bob>\n\nThanks', { field: 'comment', mentions: tokenAllowance(true) })!;
        expect(person.mentionIds).toEqual(['u-bob']);
        expect(person.document.content).toHaveLength(2);
        const machine = itemTextFromInput('Ask <@u-bob>', { field: 'comment', mentions: tokenAllowance(false) })!;
        expect(machine.mentionIds).toEqual([]);
        expect(machine.plainText).toBe('Ask <@u-bob>');
        expect(tokenAllowance(true)).toBe(EVERY_TOKEN);
        expect(tokenAllowance(false)).toBe(NO_MENTIONS);
    });

    it('turns nothing a reader would see into null', () => {
        expect(itemTextFromInput(undefined, { field: 'description' })).toBeNull();
        expect(itemTextFromInput(null, { field: 'description' })).toBeNull();
        expect(itemTextFromInput('   \n ', { field: 'description' })).toBeNull();
        expect(itemTextFromInput(doc({ type: 'paragraph' }), { field: 'description' })).toBeNull();
    });

    it('refuses a forged document with RICH_TEXT_INVALID naming the path and problem, never the text', () => {
        const js = refusal(doc(para({ type: 'text', text: 'click', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] })));
        expect(js.reason).toBe('RICH_TEXT_INVALID');
        expect(js.path).toMatch(/href$/);
        expect(js.problem).not.toContain('alert');

        expect(refusal(doc({ type: 'iframe' } as unknown as ItemTextDocument['content'][number])).reason).toBe('RICH_TEXT_INVALID');
        expect(refusal({ type: 'doc', content: 'text' }).reason).toBe('RICH_TEXT_INVALID');
        expect(refusal({ type: 'doc', content: [], extra: 1 }).reason).toBe('RICH_TEXT_INVALID');
        // Too deep: a quote in a quote, past the depth cap.
        let deep: unknown = para(t('x'));
        for (let i = 0; i < 40; i++) deep = { type: 'blockquote', content: [deep] };
        expect(refusal({ type: 'doc', content: [deep] }).problem).toMatch(/deeper/);
        // Too many nodes for a request (a converted string has its own caps).
        const many = doc(...Array.from({ length: 30_000 }, () => para(t('x'))));
        expect(refusal(many).reason).toBe('RICH_TEXT_INVALID');
        // An agent token is no mention node.
        expect(refusal(doc(para({ type: 'personMention', attrs: { id: 'agent:a1' } }))).reason).toBe('RICH_TEXT_INVALID');
    });
});

describe('itemTextFromStored and the stale check (4.1g, decisions 369 and 370)', () => {
    const stored = plainTextToItemText('First line\nsecond\n\nThird')!;
    const json = JSON.stringify(stored);
    const projection = itemTextPlainText(stored);

    it('reads the document while its projection is the stored text', () => {
        expect(itemTextFromStored(projection, json)).toEqual(stored);
        expect(storedItemTextIsCurrent(projection, json)).toBe(true);
    });

    it('accepts a projection that differs only by the normalisation, both ways', () => {
        expect(itemTextFromStored(`${projection}  \n\n`, json)).toEqual(stored);
        expect(storedItemTextIsCurrent(projection.replace('\n\n', '\n\n\n'), json)).toBe(true);
    });

    it('reads the text instead when the previous image wrote other words during the roll', () => {
        const read = itemTextFromStored('Rewritten by the old image', json)!;
        expect(itemTextPlainText(read)).toBe('Rewritten by the old image');
        expect(storedItemTextIsCurrent('Rewritten by the old image', json)).toBe(false);
    });

    it('reads the text when there is no document yet or it is unreadable', () => {
        expect(itemTextPlainText(itemTextFromStored('Not converted', null)!)).toBe('Not converted');
        expect(itemTextPlainText(itemTextFromStored('Broken', '{nope')!)).toBe('Broken');
        expect(storedItemTextIsCurrent('Not converted', null)).toBe(false);
        expect(itemTextFromStored(null, null)).toBeNull();
        expect(storedItemTextIsCurrent(null, null)).toBe(true);
    });

    it('makes a stored token a mention only where a Mention row names the person', () => {
        const read = itemTextFromStored('Ask <@u-bob> and <@u-eve>', null, ['u-bob'])!;
        expect(read).toEqual(doc(para(t('Ask '), bob, t(' and <@u-eve>'))));
    });
});
