/** @jest-environment jsdom */

/**
 * `<PageEditor>` rendered tests (sub-phase 4.1b).
 *
 * Copied from inflect-compliance `tests/rendered/rich-text-editor.test.tsx`
 * at 5528464fc54a8681956f3b9ce23ca9c075f0420e, BUSL-1.1, licensor Inflect
 * Ltd. (ADR 0001 D1; PROVENANCE.md), for the parts kept: the toolbar reached
 * by its labels, the divider (inflect's "Page break") inserting a rule, the
 * accessible editor surface, the `elementFromPoint` stub. Dropped: the
 * Markdown mode's tests (the mode is gone). Added: the editor bound to a
 * Yjs document (content another client writes appears; content typed lands in
 * the document), a read-only editor offering no toolbar, a link outside the
 * page schema's schemes refused, the slash menu's filter, and no axe
 * violations; and 4.1c's references drawn from the reads (chips, "No
 * access", recorded person chips, a reader of no work items) and the `@`
 * popup's match; and decision 446's "Create work item from selection": the
 * selection rule, the button offered only to a creator who edits, the
 * refusal's sentence, and the create dialog it opens with the selected text.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import { NextIntlClientProvider } from 'next-intl';
import * as React from 'react';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { HocuspocusProvider } from '@hocuspocus/provider';

import PageEditor, { findPeople, type PageEditorReferences } from '@/components/pages/editor/PageEditor';
import { installFetch, renderWorkspace } from '../../helpers/work-items-harness';
import { SLASH_ITEMS, filterSlashItems, workItemFromSelection } from '@/components/pages/editor/slash-menu';
import { AllSelection, EditorState, TextSelection } from '@tiptap/pm/state';
import { pageSchema } from '@/lib/pages/projection';
import messages from '../../../messages/en.json';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/pages/pg-1',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

// TipTap (ProseMirror) calls `document.elementFromPoint` while mounting the
// editor view; jsdom has no layout engine and lacks it. Stubbed for THIS file
// only (inflect's note: a global stub trips axe-core's obscured-element checks).
// `focus()` scrolls the selection into view on the next animation frame, which
// asks a Range or a Text node for its client rects; jsdom has neither method.
// Under load that frame can land inside a test, so both are stubbed here too.
beforeAll(() => {
    Document.prototype.elementFromPoint = () => null;
    const noRects = () => [] as unknown as DOMRectList;
    const zeroRect = () => new DOMRect(0, 0, 0, 0);
    for (const proto of [Range.prototype, Text.prototype] as unknown as Array<Record<string, unknown>>) {
        if (!('getClientRects' in proto)) proto.getClientRects = noRects;
        if (!('getBoundingClientRect' in proto)) proto.getBoundingClientRect = zeroRect;
    }
});

function mount(editable = true) {
    const doc = new Y.Doc();
    const provider = { awareness: new Awareness(doc) } as unknown as HocuspocusProvider;
    const utils = render(
        <NextIntlClientProvider locale="en" messages={messages}>
            <PageEditor doc={doc} provider={provider} editable={editable} />
        </NextIntlClientProvider>,
    );
    return { doc, ...utils };
}

/** A paragraph holding reference nodes by id, as another client's Yjs update would write them. */
function writeReferences(doc: Y.Doc, refs: Array<{ node: string; id: string }>) {
    const fragment = doc.getXmlFragment('default');
    const p = new Y.XmlElement('paragraph');
    const nodes = refs.map(({ node, id }) => {
        const el = new Y.XmlElement(node);
        el.setAttribute('id', id);
        return el;
    });
    p.insert(0, nodes);
    doc.transact(() => fragment.insert(fragment.length, [p]));
}

function writeParagraph(doc: Y.Doc, text: string) {
    const fragment = doc.getXmlFragment('default');
    const p = new Y.XmlElement('paragraph');
    const t = new Y.XmlText();
    t.insert(0, text);
    p.insert(0, [t]);
    doc.transact(() => fragment.insert(fragment.length, [p]));
}

describe('<PageEditor>', () => {
    it('mounts the content surface with its accessible name and the format toolbar', async () => {
        mount();
        const content = await screen.findByTestId('page-editor-content');
        expect(content).toHaveAttribute('role', 'textbox');
        expect(content).toHaveAttribute('aria-multiline', 'true');
        expect(content).toHaveAttribute('aria-label', 'Page content');
        const toolbar = screen.getByRole('toolbar', { name: 'Formatting' });
        for (const label of ['Bold', 'Italic', 'Heading 1', 'Heading 3', 'Bullet list', 'Code block', 'Table', 'Toggle', 'Callout', 'Divider', 'Insert link']) {
            expect(within(toolbar).getByLabelText(label)).toBeInTheDocument();
        }
    });

    it('shows what another client wrote, and writes what is typed into the shared document', async () => {
        const { doc } = mount();
        const content = await screen.findByTestId('page-editor-content');
        act(() => writeParagraph(doc, 'From another browser'));
        await waitFor(() => expect(content).toHaveTextContent('From another browser'));
        fireEvent.click(within(screen.getByRole('toolbar')).getByLabelText('Divider'));
        await waitFor(() => expect(content.querySelector('hr')).not.toBeNull());
        expect(doc.getXmlFragment('default').toString().toLowerCase()).toContain('horizontalrule');
    });

    it('a read-only editor shows the content and offers no toolbar', async () => {
        const { doc } = mount(false);
        const content = await screen.findByTestId('page-editor-content');
        act(() => writeParagraph(doc, 'Read me'));
        await waitFor(() => expect(content).toHaveTextContent('Read me'));
        expect(screen.queryByRole('toolbar')).toBeNull();
        expect(content).toHaveAttribute('contenteditable', 'false');
        expect(screen.getByTestId('page-editor')).toHaveAttribute('data-editable', 'false');
    });

    it('refuses a link outside the page schema\'s schemes', async () => {
        const { doc } = mount();
        await screen.findByTestId('page-editor-content');
        act(() => writeParagraph(doc, 'link text'));
        const prompt = jest.spyOn(window, 'prompt').mockReturnValue('javascript:alert(1)');
        const alert = jest.spyOn(window, 'alert').mockImplementation(() => undefined);
        fireEvent.click(screen.getByTestId('page-editor-link'));
        expect(alert).toHaveBeenCalledWith(expect.stringMatching(/not allowed/));
        expect(doc.getXmlFragment('default').toString()).not.toContain('javascript');
        prompt.mockRestore();
        alert.mockRestore();
    });

    it("the slash menu lists decision 351's blocks and 4.1c's references, filters by label and keyword, with no checkbox list", () => {
        const label = (id: string) => (messages.pages.editor.slash as Record<string, string>)[id] ?? id;
        expect(SLASH_ITEMS.map((i) => label(i.id))).toEqual([
            'Text', 'Heading 1', 'Heading 2', 'Heading 3', 'Bullet list', 'Numbered list', 'Quote', 'Code block', 'Divider', 'Table', 'Toggle', 'Callout', 'Table of contents', 'Image',
            'Work item', 'Mention work item', 'Link to page', 'Mention person', 'Create work item',
        ]);
        // The creator may also attach files here (4.4c): the image entry is offered only then.
        const creator = { reference: () => undefined, image: () => undefined, readsItems: true, createItems: true };
        const reader = { reference: () => undefined, image: null, readsItems: true, createItems: false };
        const pagesOnly = { reference: () => undefined, image: null, readsItems: false, createItems: false };
        expect(filterSlashItems('head', label, creator).map((i) => i.id)).toEqual(['heading1', 'heading2', 'heading3']);
        expect(filterSlashItems('toc', label, creator).map((i) => i.id)).toEqual(['tableOfContents']);
        expect(filterSlashItems('checkbox', label, creator)).toEqual([]);
        // "Create work item" is offered only to someone who may create work items.
        expect(filterSlashItems('create', label, creator).map((i) => i.id)).toEqual(['createWorkItem']);
        expect(filterSlashItems('create', label, reader)).toEqual([]);
        expect(filterSlashItems('', label, creator)).toHaveLength(SLASH_ITEMS.length);
        expect(filterSlashItems('', label, reader)).toHaveLength(SLASH_ITEMS.length - 2);
        expect(filterSlashItems('image', label, creator).map((i) => i.id)).toEqual(['image']);
        expect(filterSlashItems('image', label, reader)).toEqual([]);
        // A reader of pages but not of work items is offered only the page link of 4.1c's entries.
        expect(filterSlashItems('', label, pagesOnly).map((i) => i.id).slice(13)).toEqual(['linkPage']);
    });

    it('draws each reference from what the reader may see now: a chip, a page link, "No access", a person (4.1c)', async () => {
        const { calls } = installFetch({
            'GET /work-items/refs': {
                body: {
                    refs: [
                        { id: 'cmitemaaaaaaaaaaaaaaaaaaa', access: 'read', key: 'ISL-7', title: 'Ship it', stateName: 'Todo', stateCategory: 'UNSTARTED', assigneeId: null, dueDate: null, review: null },
                        { id: 'cmitembbbbbbbbbbbbbbbbbbb', access: 'none' },
                    ],
                },
            },
            'GET /pages/refs': { body: { refs: [{ id: 'cmpageaaaaaaaaaaaaaaaaaaa', access: 'read', title: 'Runbook' }] } },
            'GET /users/assignable': {
                body: [
                    { id: 'cmuseraaaaaaaaaaaaaaaaaaa', name: 'Ada Lovelace', email: 'ada@example.com' },
                    { id: 'cmuserbbbbbbbbbbbbbbbbbbb', name: 'Grace Hopper', email: 'grace@example.com' },
                ],
            },
            // Only Ada was recorded (decision 354): Grace's node is plain text.
            'GET /pages/pg-1/mentions': { body: { mentions: ['cmuseraaaaaaaaaaaaaaaaaaa'] } },
        });
        const doc = new Y.Doc();
        const provider = { awareness: new Awareness(doc) } as unknown as HocuspocusProvider;
        const references: PageEditorReferences = { pageId: 'pg-1', readsItems: true, createItems: false, people: [], resolveKey: async () => null };
        renderWorkspace(<PageEditor doc={doc} provider={provider} editable={false} references={references} />);
        const content = await screen.findByTestId('page-editor-content');
        act(() =>
            writeReferences(doc, [
                { node: 'workItemMention', id: 'cmitemaaaaaaaaaaaaaaaaaaa' },
                { node: 'workItemMention', id: 'cmitembbbbbbbbbbbbbbbbbbb' },
                { node: 'pageLink', id: 'cmpageaaaaaaaaaaaaaaaaaaa' },
                { node: 'personMention', id: 'cmuseraaaaaaaaaaaaaaaaaaa' },
                { node: 'personMention', id: 'cmuserbbbbbbbbbbbbbbbbbbb' },
                { node: 'personMention', id: 'cmusergoneeeeeeeeeeeeeeee' },
            ]),
        );
        await waitFor(() => expect(within(content).getByRole('link', { name: 'ISL-7 Ship it' })).toHaveAttribute('href', '/t/acme/work-items/cmitemaaaaaaaaaaaaaaaaaaa'));
        expect(within(content).getByRole('link', { name: 'Runbook' })).toHaveAttribute('href', '/t/acme/pages/cmpageaaaaaaaaaaaaaaaaaaa');
        expect(within(content).getByText('No access')).toBeInTheDocument();
        await waitFor(() => expect(within(content).getByText('@Ada Lovelace')).toHaveAttribute('data-recorded', 'true'));
        expect(within(content).getByText('@Grace Hopper')).toHaveAttribute('data-recorded', 'false');
        expect(within(content).getByText('@Grace Hopper')).not.toHaveClass('page-ref');
        expect(within(content).getByText('@Unknown person')).toBeInTheDocument();
        // One read for the items, by their ids, sorted; one for the pages. Nothing but the ids is stored in the document.
        const itemRead = calls.find((c) => c.path === '/work-items/refs')!;
        expect(itemRead.search.get('ids')).toBe('cmitemaaaaaaaaaaaaaaaaaaa,cmitembbbbbbbbbbbbbbbbbbb');
        expect(doc.getXmlFragment('default').toString()).not.toMatch(/Ship it|Runbook|Ada/);
    });

    it('a reader of no work items reads nothing of them: every item reference reads "No access" (4.1c)', async () => {
        const { calls } = installFetch({ 'GET /pages/refs': { body: { refs: [] } }, 'GET /pages/pg-1/mentions': { body: { mentions: [] } } });
        const doc = new Y.Doc();
        const provider = { awareness: new Awareness(doc) } as unknown as HocuspocusProvider;
        const references: PageEditorReferences = { pageId: 'pg-1', readsItems: false, createItems: false, people: [], resolveKey: async () => null };
        renderWorkspace(<PageEditor doc={doc} provider={provider} editable={false} references={references} />);
        const content = await screen.findByTestId('page-editor-content');
        act(() => {
            // An embed is a block: it stands in the fragment itself, not inside a paragraph.
            const embed = new Y.XmlElement('workItemEmbed');
            embed.setAttribute('id', 'cmitemaaaaaaaaaaaaaaaaaaa');
            doc.getXmlFragment('default').insert(0, [embed, new Y.XmlElement('paragraph')]);
        });
        await waitFor(() => expect(within(content).getByText('No access to this work item')).toBeInTheDocument());
        expect(calls.some((c) => c.path === '/work-items/refs' || c.path === '/users/assignable')).toBe(false);
    });

    it('the @ popup finds people by the start of a word in their name or address', () => {
        const people = [
            { id: 'a', label: 'Ada Lovelace' },
            { id: 'b', label: 'Grace Hopper' },
            { id: 'c', label: 'linus@example.com' },
        ];
        expect(findPeople(people, 'lov').map((p) => p.id)).toEqual(['a']);
        expect(findPeople(people, 'gr').map((p) => p.id)).toEqual(['b']);
        expect(findPeople(people, 'example').map((p) => p.id)).toEqual(['c']);
        expect(findPeople(people, 'ace')).toEqual([]);
        expect(findPeople(people, '')).toHaveLength(3);
    });

    it('has no axe violations', async () => {
        const { container } = mount();
        await screen.findByTestId('page-editor-content');
        expect(await axe(container)).toHaveNoViolations();
    });

    describe('"Create work item from selection" (decision 446)', () => {
        const schema = pageSchema();
        const doc = schema.nodeFromJSON({
            type: 'doc',
            content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'Before Fix the login page after' }] },
                { type: 'paragraph', content: [{ type: 'text', text: 'Second line' }] },
                { type: 'paragraph' },
            ],
        });
        const at = (from: number, to: number) => EditorState.create({ doc, selection: TextSelection.create(doc, from, to) });

        it('takes the selected text of one block, trimmed, and where it stands', () => {
            // The first paragraph's text starts at position 1, so "Fix the login page" (characters 7 to 25) is 8 to 26.
            expect(workItemFromSelection(at(8, 26))).toEqual({ kind: 'create', title: 'Fix the login page', from: 8, to: 26 });
            expect(workItemFromSelection(at(7, 27))).toEqual({ kind: 'create', title: 'Fix the login page', from: 7, to: 27 });
        });

        it('refuses a selection holding no text, and one across blocks', () => {
            expect(workItemFromSelection(at(3, 3))).toEqual({ kind: 'refused', reason: 'empty' });
            // The third paragraph is empty: a cursor in it (position 47) and a selection of spaces hold no text.
            expect(workItemFromSelection(at(47, 47))).toEqual({ kind: 'refused', reason: 'empty' });
            expect(workItemFromSelection(at(7, 8))).toEqual({ kind: 'refused', reason: 'empty' });
            expect(workItemFromSelection(at(26, 40))).toEqual({ kind: 'refused', reason: 'blocks' });
            expect(workItemFromSelection(EditorState.create({ doc, selection: new AllSelection(doc) }))).toEqual({ kind: 'refused', reason: 'blocks' });
        });

        const creator: PageEditorReferences = { pageId: 'pg-1', readsItems: true, createItems: true, people: [], resolveKey: async () => null };

        function mountWith(references: PageEditorReferences, editable = true) {
            installFetch({ 'GET /pages/refs': { body: { refs: [] } }, 'GET /pages/pg-1/mentions': { body: { mentions: [] } }, 'GET /users/assignable': { body: [] } });
            const ydoc = new Y.Doc();
            const provider = { awareness: new Awareness(ydoc) } as unknown as HocuspocusProvider;
            renderWorkspace(<PageEditor doc={ydoc} provider={provider} editable={editable} references={references} />);
            return ydoc;
        }

        it('is offered only to a reader who edits the page and may create work items', async () => {
            mountWith(creator);
            await screen.findByTestId('page-editor-content');
            expect(within(screen.getByRole('toolbar', { name: 'Formatting' })).getByRole('button', { name: 'Create work item from selection' })).toBeInTheDocument();
        });

        it('is not offered to a reader who may not create work items', async () => {
            mountWith({ ...creator, createItems: false });
            await screen.findByTestId('page-editor-content');
            expect(screen.getByRole('toolbar', { name: 'Formatting' })).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: 'Create work item from selection' })).toBeNull();
        });

        it('is not offered in a read-only editor, whatever the reader may create', async () => {
            mountWith(creator, false);
            await screen.findByTestId('page-editor-content');
            expect(screen.queryByRole('toolbar')).toBeNull();
            expect(screen.queryByRole('button', { name: 'Create work item from selection' })).toBeNull();
        });

        it('refuses a selection with no text with a sentence, and opens nothing', async () => {
            mountWith(creator);
            await screen.findByTestId('page-editor-content');
            fireEvent.click(screen.getByRole('button', { name: 'Create work item from selection' }));
            expect(await screen.findByText('Select some text to turn it into a work item.')).toBeInTheDocument();
            expect(screen.queryByRole('dialog')).toBeNull();
        });

        it('opens the create dialog with the selected text as the title', async () => {
            const ydoc = mountWith(creator);
            const content = await screen.findByTestId('page-editor-content');
            act(() => writeParagraph(ydoc, 'Before Fix the login page after'));
            await waitFor(() => expect(content).toHaveTextContent('Fix the login page'));
            // Select "Fix the login page" in the DOM; ProseMirror reads it on `selectionchange`.
            const text = within(content).getByText('Before Fix the login page after').firstChild as Text;
            act(() => {
                content.focus();
                window.getSelection()!.setBaseAndExtent(text, 7, text, 25);
                document.dispatchEvent(new Event('selectionchange'));
            });
            fireEvent.click(screen.getByRole('button', { name: 'Create work item from selection' }));
            const dialog = await screen.findByRole('dialog');
            await waitFor(() => expect(within(dialog).getByRole('textbox', { name: /title/i })).toHaveValue('Fix the login page'));
        });
    });
});
