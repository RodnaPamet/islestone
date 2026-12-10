/** @jest-environment jsdom */

/**
 * A page's comments (sub-phase 4.1d): `RichText` and the comments panel.
 *
 * `RichText`: the item-text set rendered as elements, a link only with an
 * allowed target, a node outside the set rendering nothing, a person chip only
 * for a recorded mention. The panel: conversations on the whole page and on
 * text (the quote read through the bridge, "removed" when the bridge finds no
 * text), resolved conversations folded, resolve and reopen, a reply, a whole-
 * page comment sent as a document, "Comment on selection" sending the bridge's
 * anchor and refusing an empty selection with a sentence, the delete held by
 * the undo toast, no write offered when the server says no, a click on a
 * highlight showing its conversation, and no axe violations. The editor is a
 * stand-in here (a text box that hands back a one-paragraph document); the
 * real item-text editor is driven by the E2E spec.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import * as React from 'react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/pages/pg-1',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

jest.mock('@/components/pages/editor/ItemTextEditor', () => ({
    __esModule: true,
    default: ({ label, onChange, initial }: { label: string; onChange: (doc: unknown) => void; initial: unknown }) => (
        <textarea
            aria-label={label}
            defaultValue={initial ? 'existing' : ''}
            onChange={(e) => onChange({ type: 'doc', content: [{ type: 'paragraph', content: e.target.value ? [{ type: 'text', text: e.target.value }] : [] }] })}
        />
    ),
}));

import PageCommentsPanel from '@/components/pages/comments/PageCommentsPanel';
import { CommentBridge, type CommentEditorHandle } from '@/components/pages/comments/comment-bridge';
import { RichText } from '@/components/pages/RichText';
import { __resetPendingUndoToastsForTest } from '@/components/ui/hooks/use-toast-with-undo';
import type { PageCommentData, PageCommentsData } from '@/lib/pages/comments';
import type { ItemTextDocument } from '@/lib/pages/item-text';
import { installFetch, renderWorkspace } from '../../helpers/work-items-harness';

const doc = (text: string): ItemTextDocument => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

const comment = (id: string, over: Partial<PageCommentData> = {}): PageCommentData => ({
    id,
    pageId: 'pg-1',
    parentCommentId: null,
    authorUserId: 'u-ada',
    body: doc(`Body of ${id}`),
    mentions: [],
    anchor: null,
    resolvedAt: null,
    resolvedByUserId: null,
    editedAt: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    affordances: { edit: true, deleteBasis: 'author' },
    attachments: [],
    ...over,
});

const ANCHOR = { from: 'AQID', to: 'BAUG' };
const DATA: PageCommentsData = {
    comments: [
        comment('c-page'),
        comment('c-text', { anchor: ANCHOR }),
        comment('c-reply', { parentCommentId: 'c-page', authorUserId: 'u-bo', affordances: { edit: false, deleteBasis: null } }),
        comment('c-done', { resolvedAt: '2026-12-02T10:00:00.000Z', resolvedByUserId: 'u-ada' }),
    ],
    truncated: false,
    mayComment: true,
    anchors: true,
};
const ROSTER = [
    { id: 'u-ada', name: 'Ada Lovelace', email: 'ada@example.com' },
    { id: 'u-bo', name: 'Bo Grant', email: 'bo@example.com' },
];

function handle(over: Partial<CommentEditorHandle> = {}): CommentEditorHandle {
    return {
        selectionAnchor: () => ({ anchor: ANCHOR, text: 'the chosen words' }),
        textAt: () => 'the anchored words',
        reveal: jest.fn(),
        ...over,
    };
}

function routes(data: PageCommentsData = DATA) {
    return installFetch({
        'GET /pages/pg-1/comments': { body: data },
        'GET /users/assignable': { body: ROSTER },
        'POST /pages/pg-1/comments': { status: 201, body: comment('c-new') },
        'PUT /pages/pg-1/comments/c-page/resolution': { body: comment('c-page', { resolvedAt: '2026-12-03T10:00:00.000Z' }) },
        'PUT /pages/pg-1/comments/c-done/resolution': { body: comment('c-done') },
        'DELETE /pages/pg-1/comments/c-page': { body: { deleted: true, basis: 'author', replies: 1 } },
    });
}

beforeEach(() => {
    __resetPendingUndoToastsForTest();
    jest.useRealTimers();
});

describe('RichText', () => {
    it('renders the item-text set, links only with an allowed target, and nothing for a node outside the set', () => {
        const document = {
            type: 'doc',
            content: [
                { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Title' }] },
                {
                    type: 'paragraph',
                    content: [
                        { type: 'text', text: 'bold', marks: [{ type: 'bold' }] },
                        { type: 'text', text: ' safe', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
                        { type: 'text', text: ' unsafe', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] },
                    ],
                },
                { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] }] },
                { type: 'table', content: [{ type: 'text', text: 'hidden table text' }] },
            ],
        } as unknown as ItemTextDocument;
        render(<RichText document={document} mentions={[]} people={new Map()} />);
        expect(screen.getByText('bold').tagName).toBe('STRONG');
        const link = screen.getByRole('link', { name: 'safe' });
        expect(link).toHaveAttribute('href', 'https://example.com');
        expect(link).toHaveAttribute('target', '_blank');
        expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
        expect(screen.queryByRole('link', { name: 'unsafe' })).toBeNull();
        expect(screen.getByText(/unsafe/)).toBeInTheDocument();
        expect(screen.getByRole('listitem')).toHaveTextContent('one');
        expect(screen.queryByText('hidden table text')).toBeNull();
    });

    it('shows a chip only for a recorded mention, plain text otherwise, and an unknown person as such', () => {
        const document: ItemTextDocument = {
            type: 'doc',
            content: [
                {
                    type: 'paragraph',
                    content: [
                        { type: 'personMention', attrs: { id: 'u-ada' } },
                        { type: 'text', text: ' and ' },
                        { type: 'personMention', attrs: { id: 'u-bo' } },
                        { type: 'text', text: ' and ' },
                        { type: 'personMention', attrs: { id: 'u-gone' } },
                    ],
                },
            ],
        };
        const { container } = render(
            <RichText
                document={document}
                mentions={['u-ada']}
                people={
                    new Map([
                        ['u-ada', 'Ada Lovelace'],
                        ['u-bo', 'Bo Grant'],
                    ])
                }
            />,
        );
        const mentions = container.querySelectorAll('[data-person-mention]');
        expect([...mentions].map((m) => [m.textContent, m.getAttribute('data-recorded')])).toEqual([
            ['@Ada Lovelace', 'true'],
            ['@Bo Grant', 'false'],
            ['@Unknown person', 'false'],
        ]);
    });
});

describe('the comments panel', () => {
    it('lists open conversations with their anchor, folds resolved ones, and has no axe violations', async () => {
        routes();
        const bridge = new CommentBridge();
        bridge.setEditor(handle());
        const { container } = renderWorkspace(<PageCommentsPanel pageId="pg-1" bridge={{ bridge }} readsPeople />);
        const conversations = await screen.findAllByTestId('page-conversation');
        expect(conversations).toHaveLength(2);
        expect(within(conversations[0]!).getByText('On the whole page')).toBeInTheDocument();
        expect(await within(conversations[0]!).findByText('Body of c-reply')).toBeInTheDocument();
        expect(within(conversations[0]!).getAllByText('Bo Grant').length).toBeGreaterThan(0);
        expect(within(conversations[1]!).getByTestId('page-comment-quote')).toHaveTextContent('the anchored words');
        expect(screen.queryByText('Body of c-done')).toBeNull();
        // The open anchored conversation is highlighted in the page.
        expect(bridge.currentHighlights().highlights).toEqual([{ id: 'c-text', anchor: ANCHOR }]);
        fireEvent.click(screen.getByRole('button', { name: 'Show resolved (1)' }));
        expect(await screen.findByText('Body of c-done')).toBeInTheDocument();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('says the anchored text was removed when the bridge finds none', async () => {
        routes();
        const bridge = new CommentBridge();
        bridge.setEditor(handle({ textAt: () => null }));
        renderWorkspace(<PageCommentsPanel pageId="pg-1" bridge={{ bridge }} readsPeople />);
        expect(await screen.findByTestId('page-comment-anchor-removed')).toHaveTextContent('The text this comment was on was removed.');
    });

    it('resolves and reopens a conversation', async () => {
        const { calls } = routes();
        renderWorkspace(<PageCommentsPanel pageId="pg-1" bridge={null} readsPeople />);
        // Both open conversations were started by Ada; the first is the whole-page one.
        fireEvent.click((await screen.findAllByRole('button', { name: 'Resolve the conversation started by Ada Lovelace' }))[0]!);
        await waitFor(() => expect(calls.find((c) => c.method === 'PUT' && c.path === '/pages/pg-1/comments/c-page/resolution')?.body).toEqual({ resolved: true }));
        fireEvent.click(screen.getByRole('button', { name: 'Show resolved (1)' }));
        fireEvent.click(await screen.findByRole('button', { name: /Reopen the conversation/ }));
        await waitFor(() => expect(calls.find((c) => c.method === 'PUT' && c.path === '/pages/pg-1/comments/c-done/resolution')?.body).toEqual({ resolved: false }));
    });

    it('sends a whole-page comment and a reply as documents', async () => {
        const { calls } = routes();
        renderWorkspace(<PageCommentsPanel pageId="pg-1" bridge={null} readsPeople />);
        fireEvent.click(await screen.findByRole('button', { name: 'Comment on the whole page' }));
        // Nothing written: refused in the browser with a sentence, nothing sent.
        fireEvent.click(await screen.findByRole('button', { name: 'Comment' }));
        expect(await screen.findByText('Write something first.')).toBeInTheDocument();
        fireEvent.change(await screen.findByRole('textbox', { name: 'New comment' }), { target: { value: 'Looks good' } });
        fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ body: doc('Looks good') }));

        fireEvent.click((await screen.findAllByRole('button', { name: 'Reply to the comment by Ada Lovelace' }))[0]!);
        fireEvent.change(await screen.findByRole('textbox', { name: 'Reply' }), { target: { value: 'Agreed' } });
        const replyButtons = screen.getAllByRole('button', { name: 'Reply' });
        fireEvent.click(replyButtons[replyButtons.length - 1]!);
        await waitFor(() => expect(calls.filter((c) => c.method === 'POST')[1]?.body).toEqual({ body: doc('Agreed'), parentCommentId: 'c-page' }));
    });

    it('comments on the selection with the bridge anchor, and refuses an empty selection with a sentence', async () => {
        const { calls } = routes();
        const bridge = new CommentBridge();
        let empty = true;
        bridge.setEditor(handle({ selectionAnchor: () => (empty ? { refused: 'empty' } : { anchor: ANCHOR, text: 'the chosen words' }) }));
        renderWorkspace(<PageCommentsPanel pageId="pg-1" bridge={{ bridge }} readsPeople />);
        fireEvent.click(await screen.findByRole('button', { name: 'Comment on selection' }));
        expect(await screen.findByText('Select some text in the page first.')).toBeInTheDocument();
        empty = false;
        fireEvent.click(screen.getByRole('button', { name: 'Comment on selection' }));
        expect(await screen.findByText('the chosen words')).toBeInTheDocument();
        fireEvent.change(await screen.findByRole('textbox', { name: 'New comment' }), { target: { value: 'Why this?' } });
        fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ body: doc('Why this?'), anchor: ANCHOR }));
    });

    it('deletes through the undo toast: nothing is sent until the window closes, and Undo sends nothing', async () => {
        const { calls } = routes();
        renderWorkspace(<PageCommentsPanel pageId="pg-1" bridge={null} readsPeople />);
        const buttons = await screen.findAllByRole('button', { name: 'Delete the comment by Ada Lovelace' });
        fireEvent.click(buttons[0]!);
        expect(await screen.findByText('Comment deleted.')).toBeInTheDocument();
        expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
        fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
        await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
        });
        expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    });

    it('offers no write when the server says the reader may not comment, and no selection on a canvas', async () => {
        routes({ ...DATA, mayComment: false, anchors: false, comments: [comment('c-page', { affordances: { edit: false, deleteBasis: null } })] });
        renderWorkspace(<PageCommentsPanel pageId="pg-1" bridge={null} readsPeople={false} />, { role: 'VIEWER' });
        expect(await screen.findByText('Body of c-page')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Comment on the whole page' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Comment on selection' })).toBeNull();
        expect(screen.queryByRole('button', { name: /Resolve/ })).toBeNull();
        expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull();
        // A reader who reads no roster sees "A member".
        expect(screen.getByText('A member')).toBeInTheDocument();
    });

    it('shows the conversation whose highlight was clicked', async () => {
        routes();
        const bridge = new CommentBridge();
        bridge.setEditor(handle());
        renderWorkspace(<PageCommentsPanel pageId="pg-1" bridge={{ bridge }} readsPeople />);
        await screen.findAllByTestId('page-conversation');
        act(() => bridge.showConversation('c-text'));
        await waitFor(() => expect(screen.getAllByTestId('page-conversation').find((el) => el.getAttribute('data-conversation-id') === 'c-text')).toHaveAttribute('data-active', 'true'));
        expect(bridge.currentHighlights().active).toBe('c-text');
    });
});
