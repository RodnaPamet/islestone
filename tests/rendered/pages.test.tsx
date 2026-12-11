/** @jest-environment jsdom */

/**
 * The page views (sub-phase 4.1a): a tree's top level with its links, the
 * expand button reading a page's subpages, the writes offered only where the
 * server said so (a viewer and an archived project see none), the undo-toast
 * delete, the reorder by neighbour, the create dialog, the rename sending its
 * version, and a page's breadcrumb, header and body slot; since 4.2a, "New
 * canvas" sending `kind: 'CANVAS'` and a canvas page opening the canvas body
 * read-only in place of the text editor; since 4.6a, "New canvas" offering
 * Whiteboard, Electrical design or the Solar single-line diagram only where
 * the server offers electrical design, and an electrical design canvas
 * handing its editor the kind, its tools and the starter to draw.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

const push = jest.fn();
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push, replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/pages',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

// The body is the collaborative editor (4.1b), tested on its own
// (tests/rendered/pages/page-editor.test.tsx); here it is the page's slot.
jest.mock('@/components/pages/editor/PageBody', () => ({
    PageBody: ({ pageId }: { pageId: string }) => <div data-testid="page-body" data-page-id={pageId} />,
}));

// The comments panel (4.1d) is tested on its own (tests/rendered/pages/page-comments.test.tsx);
// here a stand-in says whether the page handed it a bridge (a text page) or none (a canvas).
jest.mock('@/components/pages/comments/PageCommentsPanel', () => ({
    __esModule: true,
    default: ({ pageId, bridge }: { pageId: string; bridge: unknown }) => <div data-testid="page-comments-panel" data-page-id={pageId} data-bridge={bridge ? 'yes' : 'no'} />,
}));

// The canvas's editor is tldraw behind next/dynamic (4.2a); here a stand-in
// says which props it was given. CanvasBody itself is rendered, over a
// stand-in for the page's collaboration document (4.2b), whose state each
// test sets.
jest.mock('@/components/canvas/CanvasEditor', () => ({
    __esModule: true,
    default: ({
        theme,
        editable,
        variant,
        userId,
        canvasKind,
        electrical,
    }: {
        theme: string;
        editable: boolean;
        variant: string;
        userId: string;
        canvasKind?: string;
        electrical?: { tools: boolean; starter: string | null; onStarterPlaced?: () => void } | null;
    }) => (
        <div
            data-testid="canvas-editor"
            data-theme-name={theme}
            data-editable={String(editable)}
            data-variant={variant}
            data-user-id={userId}
            data-canvas-kind={canvasKind}
            data-electrical-tools={electrical ? String(electrical.tools) : 'none'}
            data-starter={electrical?.starter ?? ''}
        >
            {electrical?.starter && (
                <button type="button" onClick={() => electrical.onStarterPlaced?.()}>
                    Starter drawn
                </button>
            )}
        </div>
    ),
}));
const canvasCollab: { current: Record<string, unknown> } = { current: {} };
jest.mock('@/components/pages/editor/use-page-collaboration', () => ({
    __esModule: true,
    usePageCollaboration: () => canvasCollab.current,
}));

import { PageTreeView } from '@/components/pages/PageTreeView';
import { PageView } from '@/components/pages/PageView';
import { __resetPendingUndoToastsForTest } from '@/components/ui/hooks/use-toast-with-undo';
import type { PageAffordances, PageChildren, PageDetail, PageNode, PageTreeOption } from '@/lib/pages/types';

import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

const at = '2026-11-20T10:00:00.000Z';
const node = (id: string, title: string, childCount = 0, parentId: string | null = null): PageNode => ({
    id,
    projectId: null,
    parentId,
    title,
    kind: 'TEXT',
    canvasKind: null,
    version: 1,
    createdByUserId: 'u-ada',
    createdAt: at,
    updatedAt: at,
    contentUpdatedAt: null,
    childCount,
});
const SPEC = node('pg-1', 'Spec', 2);
const NOTES = node('pg-2', 'Meeting minutes');
const TOP: PageChildren = { pages: [SPEC, NOTES], nextAfter: null };
const UNDER_SPEC: PageChildren = { pages: [node('pg-3', 'Goals', 0, 'pg-1'), node('pg-4', 'Risks', 0, 'pg-1')], nextAfter: null };
const ALL: PageAffordances = { view: true, create: true, edit: true, comment: true, delete: true };
const READ: PageAffordances = { view: true, create: false, edit: false, comment: false, delete: false };
const TREES: PageTreeOption[] = [{ key: { kind: 'workspace' }, label: 'Workspace pages' }];
const TREE_GET = 'GET /pages';

beforeEach(() => {
    __resetPendingUndoToastsForTest();
    jest.useRealTimers();
    push.mockReset();
});

describe('a page tree', () => {
    it('lists the top level, links each page, reads subpages when expanded, with no axe violations', async () => {
        const { calls } = installFetch({
            [TREE_GET]: (rec) => ({ body: rec.search.get('parentId') === 'pg-1' ? UNDER_SPEC : TOP }),
        });
        const { container } = renderWorkspace(<PageTreeView scope={{ kind: 'workspace' }} initialChildren={TOP} affordances={ALL} trees={TREES} />);
        const list = screen.getByRole('list', { name: 'Workspace pages' });
        expect(within(list).getByRole('link', { name: 'Spec' })).toHaveAttribute('href', '/t/acme/pages/pg-1');
        expect(within(list).getByRole('link', { name: 'Meeting minutes' })).toBeInTheDocument();
        const expand = screen.getByRole('button', { name: 'Expand Spec (2 subpages)' });
        expect(expand).toHaveAttribute('aria-expanded', 'false');
        // A page without subpages offers no expand.
        expect(screen.queryByRole('button', { name: /Expand Meeting minutes/ })).toBeNull();
        fireEvent.click(expand);
        const sub = await screen.findByRole('list', { name: 'Subpages of Spec' });
        expect(within(sub).getAllByRole('link').map((a) => a.textContent)).toEqual(['Goals', 'Risks']);
        expect(calls.some((c) => c.path === '/pages' && c.search.get('parentId') === 'pg-1' && c.search.get('scope') === 'workspace')).toBe(true);
        expect(screen.getByRole('button', { name: 'Move Spec up' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Move Meeting minutes down' })).toBeDisabled();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('offers no write to a viewer, nor in an archived project', () => {
        installFetch({ [TREE_GET]: { body: TOP } });
        const { unmount } = renderWorkspace(<PageTreeView scope={{ kind: 'workspace' }} initialChildren={TOP} affordances={READ} trees={TREES} />, { role: 'VIEWER' });
        expect(screen.queryByRole('button', { name: 'Page' })).toBeNull();
        expect(screen.queryByRole('button', { name: /^(Rename|Move|Delete|New subpage) / })).toBeNull();
        expect(screen.queryByRole('heading', { name: 'Deleted pages' })).toBeNull();
        unmount();
        renderWorkspace(
            <PageTreeView
                scope={{ kind: 'project', projectId: 'p-1', keyPrefix: 'ISL', name: 'Islestone', archived: true }}
                initialChildren={TOP}
                affordances={READ}
                trees={TREES}
            />,
        );
        expect(screen.getByText('This project is archived: its pages can be read, not changed.')).toBeInTheDocument();
        expect(screen.getByRole('list', { name: 'Islestone pages' })).toBeInTheDocument();
    });

    it('deletes through the undo toast: nothing is sent until the window closes, and Undo sends nothing', async () => {
        const { calls } = installFetch({ [TREE_GET]: { body: TOP }, 'DELETE /pages/pg-2': { body: { deleted: true, deletionId: 'd', pages: 1 } } });
        renderWorkspace(<PageTreeView scope={{ kind: 'workspace' }} initialChildren={TOP} affordances={ALL} trees={TREES} />);
        fireEvent.click(screen.getByRole('button', { name: 'Delete Meeting minutes' }));
        expect(await screen.findByText('Deleted Meeting minutes and the pages below it')).toBeInTheDocument();
        expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
        fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
        await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
        });
        expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    });

    it('moves a page down by naming its neighbour, and creates a page then opens it', async () => {
        const { calls } = installFetch({
            [TREE_GET]: { body: TOP },
            'POST /pages/pg-1/move': { body: SPEC },
            'POST /pages': { status: 201, body: node('pg-9', 'Untitled') },
        });
        renderWorkspace(<PageTreeView scope={{ kind: 'workspace' }} initialChildren={TOP} affordances={ALL} trees={TREES} />);
        fireEvent.click(screen.getByRole('button', { name: 'Move Spec down' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'POST' && c.path === '/pages/pg-1/move')?.body).toEqual({ projectId: null, parentId: null, afterId: 'pg-2' }));
        fireEvent.click(screen.getByRole('button', { name: 'Page' }));
        const dialog = await screen.findByRole('dialog');
        fireEvent.click(within(dialog).getByRole('button', { name: 'Create page' }));
        await waitFor(() => expect(push).toHaveBeenCalledWith('/t/acme/pages/pg-9'));
        expect(calls.find((c) => c.method === 'POST' && c.path === '/pages')?.body).toEqual({ projectId: null, parentId: null });
    });
});

describe('a canvas (4.2a, 4.2b)', () => {
    it('is created from the tree with kind CANVAS, in its own words', async () => {
        const { calls } = installFetch({ [TREE_GET]: { body: TOP }, 'POST /pages': { status: 201, body: { ...node('pg-8', 'Board'), kind: 'CANVAS' } } });
        renderWorkspace(<PageTreeView scope={{ kind: 'workspace' }} initialChildren={TOP} affordances={ALL} trees={TREES} />);
        fireEvent.click(screen.getByRole('button', { name: 'Canvas' }));
        const dialog = await screen.findByRole('dialog', { name: 'New canvas' });
        fireEvent.change(within(dialog).getByLabelText(/Title/), { target: { value: 'Board' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Create canvas' }));
        await waitFor(() => expect(push).toHaveBeenCalledWith('/t/acme/pages/pg-8'));
        expect(calls.find((c) => c.method === 'POST' && c.path === '/pages')?.body).toEqual({ projectId: null, parentId: null, kind: 'CANVAS', title: 'Board' });
    });

    it('offers no kind choice where electrical design is off: "New canvas" makes a whiteboard (4.6a)', async () => {
        installFetch({ [TREE_GET]: { body: TOP } });
        renderWorkspace(<PageTreeView scope={{ kind: 'workspace' }} initialChildren={TOP} affordances={ALL} trees={TREES} canvasKinds={{ electricalDesign: false }} />);
        fireEvent.click(screen.getByRole('button', { name: 'Canvas' }));
        const dialog = await screen.findByRole('dialog', { name: 'New canvas' });
        expect(within(dialog).queryByRole('radio')).toBeNull();
    });

    it('offers Whiteboard, Electrical design and the Solar single-line diagram where it is on, and opens the starter (4.6a, decisions 401 and 412)', async () => {
        const { calls } = installFetch({
            [TREE_GET]: { body: TOP },
            'POST /pages': { status: 201, body: { ...node('pg-7', 'Roof'), kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' } },
        });
        renderWorkspace(<PageTreeView scope={{ kind: 'workspace' }} initialChildren={TOP} affordances={ALL} trees={TREES} canvasKinds={{ electricalDesign: true }} />);
        fireEvent.click(screen.getByRole('button', { name: 'Canvas' }));
        const dialog = await screen.findByRole('dialog', { name: 'New canvas' });
        // The choice is loaded on demand (`CanvasKindChoice.tsx`), so the page tree's first load does not carry it.
        const choices = await within(dialog).findAllByRole('radio');
        expect(choices).toHaveLength(3);
        expect(within(dialog).getByRole('radio', { name: /^Whiteboard/ })).toBeChecked();
        fireEvent.click(within(dialog).getByRole('radio', { name: /^Solar single-line diagram/ }));
        fireEvent.change(within(dialog).getByLabelText(/Title/), { target: { value: 'Roof' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Create canvas' }));
        await waitFor(() => expect(push).toHaveBeenCalledWith('/t/acme/pages/pg-7?starter=solar-sld'));
        expect(calls.find((c) => c.method === 'POST' && c.path === '/pages')?.body).toEqual({
            projectId: null,
            parentId: null,
            kind: 'CANVAS',
            canvasKind: 'ELECTRICAL_DESIGN',
            title: 'Roof',
        });
    });

    it('sends Electrical design with no starter, and a whiteboard with no kind named (4.6a)', async () => {
        const { calls } = installFetch({
            [TREE_GET]: { body: TOP },
            'POST /pages': { status: 201, body: { ...node('pg-6', 'Plan'), kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' } },
        });
        renderWorkspace(<PageTreeView scope={{ kind: 'workspace' }} initialChildren={TOP} affordances={ALL} trees={TREES} canvasKinds={{ electricalDesign: true }} />);
        fireEvent.click(screen.getByRole('button', { name: 'Canvas' }));
        const dialog = await screen.findByRole('dialog', { name: 'New canvas' });
        fireEvent.click(await within(dialog).findByRole('radio', { name: /^Electrical design/ }));
        fireEvent.click(within(dialog).getByRole('button', { name: 'Create canvas' }));
        await waitFor(() => expect(push).toHaveBeenCalledWith('/t/acme/pages/pg-6'));
        expect(calls.find((c) => c.method === 'POST' && c.path === '/pages')?.body).toEqual({ projectId: null, parentId: null, kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' });
    });

    it('offers no canvas create to a reader', () => {
        installFetch({ [TREE_GET]: { body: TOP } });
        renderWorkspace(<PageTreeView scope={{ kind: 'workspace' }} initialChildren={TOP} affordances={READ} trees={TREES} />, { role: 'VIEWER' });
        expect(screen.queryByRole('button', { name: 'Canvas' })).toBeNull();
    });

    const CANVAS: PageDetail = {
        page: { ...node('pg-8', 'Board'), kind: 'CANVAS' },
        scope: { kind: 'workspace' },
        ancestors: [],
        level: 1,
        subpageFits: true,
        children: { pages: [], nextAfter: null },
        affordances: ALL,
    };
    function setCollab(over: Record<string, unknown> = {}) {
        // The provider is never used by the stand-in editor; an object says one is open.
        canvasCollab.current = { doc: {}, provider: {}, status: 'connected', access: 'write', full: null, ...over };
    }
    function setWide(wide: boolean) {
        // The setup defines it writable, not configurable: assign it.
        window.matchMedia = ((query: string) => ({ matches: wide, media: query, addEventListener: jest.fn(), removeEventListener: jest.fn() })) as unknown as typeof window.matchMedia;
    }
    const originalMatchMedia = window.matchMedia;
    afterEach(() => {
        window.matchMedia = originalMatchMedia;
    });

    it('opens the canvas body on a small screen as the read-only preview, not the text editor, with no axe violations', async () => {
        setWide(false);
        setCollab();
        installFetch({ 'GET /pages/pg-8': { body: CANVAS } });
        const { container } = renderWorkspace(<PageView initialDetail={CANVAS} trees={TREES} work={null} />);
        expect(screen.queryByTestId('page-body')).toBeNull();
        expect(screen.getByTestId('canvas-body')).toHaveAttribute('data-page-id', 'pg-8');
        expect(screen.getByRole('region', { name: 'Canvas' })).toBeInTheDocument();
        const editor = await screen.findByTestId('canvas-editor');
        expect(editor).toHaveAttribute('data-editable', 'false');
        expect(editor).toHaveAttribute('data-variant', 'preview');
        expect(editor).toHaveAttribute('data-theme-name', 'light');
        expect(screen.getByText('Read only. Open on a larger screen to edit.')).toBeInTheDocument();
        // A canvas takes whole-page comments only: its panel is handed no bridge to the text (4.1d).
        expect(await screen.findByTestId('page-comments-panel')).toHaveAttribute('data-bridge', 'no');
        expect(await axe(container)).toHaveNoViolations();
    });

    it('edits the canvas on a wide screen when the server grants write access (4.2b)', async () => {
        setWide(true);
        setCollab();
        installFetch({ 'GET /pages/pg-8': { body: CANVAS } });
        renderWorkspace(<PageView initialDetail={CANVAS} trees={TREES} work={null} />);
        const editor = await screen.findByTestId('canvas-editor');
        expect(editor).toHaveAttribute('data-editable', 'true');
        expect(editor).toHaveAttribute('data-variant', 'editor');
        expect(screen.queryByTestId('canvas-body-status')).toBeNull();
    });

    it("hands an electrical design canvas's editor its kind, its tools and the starter to draw (4.6a)", async () => {
        setWide(true);
        setCollab();
        const SLD: PageDetail = { ...CANVAS, page: { ...CANVAS.page, canvasKind: 'ELECTRICAL_DESIGN' } };
        installFetch({ 'GET /pages/pg-8': { body: SLD } });
        renderWorkspace(<PageView initialDetail={SLD} trees={TREES} work={null} electrical starter="solar-sld" />);
        const editor = await screen.findByTestId('canvas-editor');
        expect(editor).toHaveAttribute('data-canvas-kind', 'electricalDesign');
        expect(editor).toHaveAttribute('data-electrical-tools', 'true');
        expect(editor).toHaveAttribute('data-starter', 'solar-sld');
        // Once the editor has drawn it, the starter leaves the address, so a reload never asks again.
        window.history.replaceState(null, '', '/t/acme/pages?starter=solar-sld');
        fireEvent.click(screen.getByRole('button', { name: 'Starter drawn' }));
        expect(window.location.search).toBe('');
        expect(window.location.pathname).toBe('/t/acme/pages');
    });

    it('offers no electrical tools where the setting is off, and none on a whiteboard (decision 411)', async () => {
        setWide(true);
        setCollab();
        const SLD: PageDetail = { ...CANVAS, page: { ...CANVAS.page, canvasKind: 'ELECTRICAL_DESIGN' } };
        installFetch({ 'GET /pages/pg-8': { body: SLD } });
        const { unmount } = renderWorkspace(<PageView initialDetail={SLD} trees={TREES} work={null} electrical={false} />);
        const off = await screen.findByTestId('canvas-editor');
        expect(off).toHaveAttribute('data-canvas-kind', 'electricalDesign');
        expect(off).toHaveAttribute('data-electrical-tools', 'false');
        unmount();
        installFetch({ 'GET /pages/pg-8': { body: CANVAS } });
        renderWorkspace(<PageView initialDetail={CANVAS} trees={TREES} work={null} electrical starter="solar-sld" />);
        const board = await screen.findByTestId('canvas-editor');
        expect(board).toHaveAttribute('data-canvas-kind', 'whiteboard');
        expect(board).toHaveAttribute('data-electrical-tools', 'none');
    });

    it('says read only when the server grants read access, and the editor does not edit', async () => {
        setWide(true);
        setCollab({ access: 'read' });
        installFetch({ 'GET /pages/pg-8': { body: CANVAS } });
        renderWorkspace(<PageView initialDetail={CANVAS} trees={TREES} work={null} />);
        expect(await screen.findByTestId('canvas-editor')).toHaveAttribute('data-editable', 'false');
        expect(screen.getByText('Read only: you can see this canvas, not change it.')).toBeInTheDocument();
    });

    it('waits for the first sync before it mounts the editor', () => {
        setWide(true);
        setCollab({ status: 'connecting' });
        installFetch({ 'GET /pages/pg-8': { body: CANVAS } });
        renderWorkspace(<PageView initialDetail={CANVAS} trees={TREES} work={null} />);
        expect(screen.queryByTestId('canvas-editor')).toBeNull();
        expect(screen.getByText('Connecting…')).toBeInTheDocument();
    });

    it('names the cap when the server refused a store past one', async () => {
        setWide(true);
        setCollab({ full: { cap: 'shapes', count: 2001, limit: 2000 } });
        installFetch({ 'GET /pages/pg-8': { body: CANVAS } });
        renderWorkspace(<PageView initialDetail={CANVAS} trees={TREES} work={null} />);
        await screen.findByTestId('canvas-editor');
        // The test translator leaves ICU `number` and `select` arguments as written; the message is the point.
        expect(screen.getByTestId('canvas-body-status')).toHaveTextContent(/^This canvas is full: /);
    });

    it('shows no canvas once the server refuses the person', () => {
        setWide(true);
        setCollab({ status: 'forbidden', provider: null });
        installFetch({ 'GET /pages/pg-8': { body: CANVAS } });
        renderWorkspace(<PageView initialDetail={CANVAS} trees={TREES} work={null} />);
        expect(screen.queryByRole('region', { name: 'Canvas' })).toBeNull();
        expect(screen.getByText(/You can no longer open this canvas/)).toBeInTheDocument();
    });
});

describe('a page', () => {
    const DETAIL: PageDetail = {
        page: { ...node('pg-3', 'Goals', 0, 'pg-1'), projectId: 'p-1', version: 4 },
        scope: { kind: 'project', projectId: 'p-1', keyPrefix: 'ISL', name: 'Islestone', archived: false },
        ancestors: [{ id: 'pg-1', title: 'Spec' }],
        level: 2,
        subpageFits: true,
        children: { pages: [], nextAfter: null },
        affordances: ALL,
    };

    it('shows its breadcrumb, header actions and its body, and renames with its version', async () => {
        const { calls } = installFetch({ 'GET /pages/pg-3': { body: DETAIL }, 'PATCH /pages/pg-3': { body: { ...DETAIL.page, title: 'Aims', version: 5 } } });
        const { container } = renderWorkspace(<PageView initialDetail={DETAIL} trees={TREES} work={null} />);
        expect(screen.getByRole('link', { name: 'Islestone pages' })).toHaveAttribute('href', '/t/acme/projects/ISL/pages');
        expect(screen.getByRole('link', { name: 'Spec' })).toHaveAttribute('href', '/t/acme/pages/pg-1');
        expect(screen.getByTestId('page-body')).toHaveAttribute('data-page-id', 'pg-3');
        expect(screen.getByText('No subpages.')).toBeInTheDocument();
        // Its comments follow, under their own heading, the panel joined to the text (4.1d).
        expect(screen.getByRole('heading', { level: 2, name: 'Comments' })).toBeInTheDocument();
        expect(await screen.findByTestId('page-comments-panel')).toHaveAttribute('data-bridge', 'yes');
        fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
        const dialog = await screen.findByRole('dialog');
        const input = within(dialog).getByLabelText(/Title/);
        fireEvent.change(input, { target: { value: 'Aims' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Rename page' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'PATCH')).toBeDefined());
        const patch = calls.find((c) => c.method === 'PATCH')!;
        expect(patch.body).toEqual({ title: 'Aims' });
        expect(patch.ifMatch).toBe('"4"');
        expect(await axe(container)).toHaveNoViolations();
    });

    it('says whether the reader watches the page, and watches or stops (4.1c, decision 364)', async () => {
        const { calls } = installFetch({
            'GET /pages/pg-3': { body: DETAIL },
            'GET /pages/pg-3/watch': { body: { watching: false, watchers: 1 } },
            'PUT /pages/pg-3/watch': { body: { watching: true, watchers: 2 } },
            'DELETE /pages/pg-3/watch': { body: { watching: false, watchers: 1 } },
        });
        renderWorkspace(<PageView initialDetail={{ ...DETAIL, affordances: READ }} trees={TREES} work={null} />, { role: 'VIEWER' });
        const watch = await screen.findByRole('button', { name: 'Watch' });
        expect(watch).toHaveAttribute('aria-pressed', 'false');
        fireEvent.click(watch);
        const stop = await screen.findByRole('button', { name: 'Stop watching' });
        expect(calls.some((c) => c.method === 'PUT' && c.path.endsWith('/pages/pg-3/watch'))).toBe(true);
        fireEvent.click(stop);
        await screen.findByRole('button', { name: 'Watch' });
        expect(calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/pages/pg-3/watch'))).toBe(true);
    });

    it('offers nothing to change to a reader, and no subpage past ten levels', () => {
        installFetch({ 'GET /pages/pg-3': { body: { ...DETAIL, affordances: READ } } });
        const { unmount } = renderWorkspace(<PageView initialDetail={{ ...DETAIL, affordances: READ }} trees={TREES} work={null} />, { role: 'VIEWER' });
        expect(screen.queryByRole('button', { name: /^(Rename|Move…|Delete|New subpage)$/ })).toBeNull();
        unmount();
        const deep = { ...DETAIL, level: 10, subpageFits: false };
        installFetch({ 'GET /pages/pg-3': { body: deep } });
        renderWorkspace(<PageView initialDetail={deep} trees={TREES} work={null} />);
        expect(screen.queryByRole('button', { name: 'New subpage' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Rename' })).toBeInTheDocument();
    });
});
