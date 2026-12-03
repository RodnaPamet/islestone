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
 * violations.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import { NextIntlClientProvider } from 'next-intl';
import * as React from 'react';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { HocuspocusProvider } from '@hocuspocus/provider';

import PageEditor from '@/components/pages/editor/PageEditor';
import { SLASH_ITEMS, filterSlashItems } from '@/components/pages/editor/slash-menu';
import messages from '../../../messages/en.json';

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

    it("the slash menu lists decision 351's blocks and filters by label and keyword, with no checkbox list", () => {
        const label = (id: string) => (messages.pages.editor.slash as Record<string, string>)[id] ?? id;
        expect(SLASH_ITEMS.map((i) => label(i.id))).toEqual([
            'Text', 'Heading 1', 'Heading 2', 'Heading 3', 'Bullet list', 'Numbered list', 'Quote', 'Code block', 'Divider', 'Table', 'Toggle', 'Callout', 'Table of contents',
        ]);
        expect(filterSlashItems('head', label).map((i) => i.id)).toEqual(['heading1', 'heading2', 'heading3']);
        expect(filterSlashItems('toc', label).map((i) => i.id)).toEqual(['tableOfContents']);
        expect(filterSlashItems('todo', label)).toEqual([]);
        expect(filterSlashItems('', label)).toHaveLength(SLASH_ITEMS.length);
    });

    it('has no axe violations', async () => {
        const { container } = mount();
        await screen.findByTestId('page-editor-content');
        expect(await axe(container)).toHaveNoViolations();
    });
});
