/**
 * A text field's draft beside the server's text (sub-phase 4.3b): it follows
 * the server only while it is not being changed, and a kept draft is saved on
 * the version it started from, so someone else's change is a conflict.
 */
import { draftBasis, followDraft } from '@/components/work-items/detail/draft-basis';
import type { WorkItemRow } from '@/lib/work-items/types';

describe('followDraft', () => {
    it('takes the server\'s first text', () => {
        expect(followDraft(null, '', { text: 'Fix the boiler', version: 1 })).toEqual({ base: { text: 'Fix the boiler', version: 1 }, text: 'Fix the boiler', adopted: true });
    });

    it('follows the server while the draft is unchanged', () => {
        expect(followDraft({ text: 'a', version: 1 }, 'a', { text: 'b', version: 2 })).toEqual({ base: { text: 'b', version: 2 }, text: 'b', adopted: true });
    });

    it('keeps a changed draft and the version it started from', () => {
        expect(followDraft({ text: 'a', version: 1 }, 'a, mine', { text: 'b', version: 2 })).toEqual({ base: { text: 'a', version: 1 }, text: null, adopted: false });
    });

    it('a draft the server now holds (its own save) moves its base', () => {
        expect(followDraft({ text: 'a', version: 1 }, 'mine', { text: 'mine', version: 2 })).toEqual({ base: { text: 'mine', version: 2 }, text: null, adopted: false });
    });
});

describe('followDraft over item-text documents (4.1g)', () => {
    type Doc = { type: 'doc'; content: Array<{ type: string; text?: string }> } | null;
    const doc = (text: string): Doc => ({ type: 'doc', content: [{ type: 'text', text }] });
    const same = (a: Doc, b: Doc) => JSON.stringify(a) === JSON.stringify(b);

    it('compares by content, not identity: an equal document is no change', () => {
        expect(followDraft<Doc>({ text: doc('a'), version: 1 }, doc('a'), { text: doc('a'), version: 2 }, same)).toEqual({ base: { text: doc('a'), version: 2 }, text: null, adopted: false });
    });

    it('adopts a cleared description (null) while the draft is untouched', () => {
        expect(followDraft<Doc>({ text: doc('a'), version: 1 }, doc('a'), { text: null, version: 2 }, same)).toEqual({ base: { text: null, version: 2 }, text: null, adopted: true });
    });

    it('keeps a changed document draft on its first version', () => {
        expect(followDraft<Doc>({ text: doc('a'), version: 1 }, doc('a, mine'), { text: doc('b'), version: 2 }, same)).toEqual({ base: { text: doc('a'), version: 1 }, text: null, adopted: false });
    });
});

describe('draftBasis', () => {
    const row = { id: 'w1', title: 'b', description: 'theirs', version: 2 } as unknown as WorkItemRow;

    it('sends a kept draft on the version and text it started from', () => {
        expect(draftBasis(row, 'title', { text: 'a', version: 1 })).toMatchObject({ version: 1, title: 'a' });
        expect(draftBasis(row, 'description', { text: '', version: 1 })).toMatchObject({ version: 1, description: null });
    });

    it('sends the row itself when nothing moved meanwhile', () => {
        expect(draftBasis(row, 'title', { text: 'b', version: 2 })).toBe(row);
        expect(draftBasis(row, 'title', null)).toBe(row);
    });
});
