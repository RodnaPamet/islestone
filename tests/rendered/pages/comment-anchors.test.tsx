/** @jest-environment jsdom */

/**
 * Comment anchors in the page editor (sub-phase 4.1d; decision 355): a
 * selection becomes two Yjs relative positions that follow the text as
 * another client edits it, the range is read back live, a removed text reads
 * as none, an anchor is drawn as a decoration (never a mark: the Yjs state
 * holds nothing of it), and the item-text editor's toolbar offers only the
 * item-text formats.
 */
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import * as React from 'react';
import * as Y from 'yjs';
import { Editor } from '@tiptap/react';
import Collaboration from '@tiptap/extension-collaboration';

import { CommentBridge } from '@/components/pages/comments/comment-bridge';
import { CommentAnchors, anchorRange, commentAnchorsKey, commentEditorHandle } from '@/components/pages/editor/comment-anchors';
import ItemTextEditor from '@/components/pages/editor/ItemTextEditor';
import { PAGE_FRAGMENT, pageSchemaExtensions } from '@/lib/pages/schema';
import messages from '../../../messages/en.json';

beforeAll(() => {
    Document.prototype.elementFromPoint = () => null;
    const noRects = () => [] as unknown as DOMRectList;
    const zeroRect = () => new DOMRect(0, 0, 0, 0);
    for (const proto of [Range.prototype, Text.prototype] as unknown as Array<Record<string, unknown>>) {
        if (!('getClientRects' in proto)) proto.getClientRects = noRects;
        if (!('getBoundingClientRect' in proto)) proto.getBoundingClientRect = zeroRect;
    }
});

function paragraph(doc: Y.Doc, text: string) {
    const fragment = doc.getXmlFragment(PAGE_FRAGMENT);
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText(text)]);
    doc.transact(() => fragment.insert(fragment.length, [p]));
    return p;
}

function mount(bridge: CommentBridge) {
    const doc = new Y.Doc();
    paragraph(doc, 'Hello brave new world');
    const element = document.createElement('div');
    document.body.appendChild(element);
    const editor = new Editor({
        element,
        extensions: [...pageSchemaExtensions(), Collaboration.configure({ document: doc, field: PAGE_FRAGMENT }), CommentAnchors.configure({ bridge })],
    });
    return { doc, editor };
}

describe('comment anchors', () => {
    it('follow the text through another client’s edit, read back live, and read as none once the text is removed', () => {
        const bridge = new CommentBridge();
        const { doc, editor } = mount(bridge);
        const text = editor.state.doc.textContent;
        expect(text).toBe('Hello brave new world');
        // "brave" is at 7..12 (1 for the paragraph's opening).
        editor.commands.setTextSelection({ from: 7, to: 12 });
        const handle = commentEditorHandle(editor);
        const asked = handle.selectionAnchor();
        if ('refused' in asked) throw new Error(`refused: ${asked.refused}`);
        expect(asked.text).toBe('brave');
        expect(asked.anchor.from).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);

        // Another client inserts before the anchor: the range moves with the text.
        const yText = doc.getXmlFragment(PAGE_FRAGMENT).get(0) as Y.XmlElement;
        doc.transact(() => (yText.get(0) as Y.XmlText).insert(0, 'Oh, '));
        expect(handle.textAt(asked.anchor)).toBe('brave');
        expect(anchorRange(editor.state, asked.anchor)).toEqual({ from: 11, to: 16 });

        // The anchor is a decoration drawn from the bridge, never a mark in the shared state.
        bridge.setHighlights([{ id: 'c-1', anchor: asked.anchor }], 'c-1');
        const decorations = commentAnchorsKey.getState(editor.state)?.find() ?? [];
        expect(decorations).toHaveLength(1);
        expect(JSON.stringify(doc.getXmlFragment(PAGE_FRAGMENT).toJSON())).not.toMatch(/comment/);

        // The text is removed: nothing to read, nothing to draw.
        doc.transact(() => (yText.get(0) as Y.XmlText).delete(10, 6));
        expect(handle.textAt(asked.anchor)).toBeNull();
        expect(commentAnchorsKey.getState(editor.state)?.find() ?? []).toHaveLength(0);
        editor.destroy();
    });

    it('refuses an empty selection and an anchor that is not base64', () => {
        const { editor } = mount(new CommentBridge());
        const handle = commentEditorHandle(editor);
        editor.commands.setTextSelection(3);
        expect(handle.selectionAnchor()).toEqual({ refused: 'empty' });
        expect(handle.textAt({ from: 'not base64!', to: 'AQID' })).toBeNull();
        editor.destroy();
    });
});

describe('the item-text editor', () => {
    it('offers only the item-text formats and a labelled text box', async () => {
        render(
            <NextIntlClientProvider locale="en" messages={messages}>
                <ItemTextEditor initial={null} onChange={() => undefined} people={[]} label="New comment" />
            </NextIntlClientProvider>,
        );
        expect(await screen.findByRole('textbox', { name: 'New comment' })).toBeInTheDocument();
        const toolbar = screen.getByRole('toolbar');
        expect(toolbar).toContainElement(screen.getByRole('button', { name: messages.pages.editor.bold }));
        expect(screen.queryByRole('button', { name: messages.pages.editor.table })).toBeNull();
        expect(screen.queryByRole('button', { name: messages.pages.editor.toggle })).toBeNull();
        expect(screen.queryByRole('button', { name: messages.pages.editor.callout })).toBeNull();
    });
});
