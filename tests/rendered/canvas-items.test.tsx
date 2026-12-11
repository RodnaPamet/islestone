/** @jest-environment jsdom */

/**
 * Work items on a canvas, everything but tldraw (sub-phase 4.2c; decisions
 * 392 to 394): an item shape's card reads the item as this reader may see it
 * now, and "No access" the same for a hidden, deleted or purged item; the
 * bar offers only what the server's affordances say and waits for a
 * selection; "Add work item" places the items chosen from the palette's
 * search; "Create work items" sends one all-or-nothing create with a title
 * per shape and the fields the type requires, and refuses a type that
 * requires a description. Queries by role or label.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/pages/cv-1',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import {
    AddWorkItemDialog,
    CanvasItemsBar,
    CanvasItemsProvider,
    CreateWorkItemsDialog,
    WorkItemCard,
} from '@/components/canvas/CanvasItems';
import type { CanvasAffordances } from '@/lib/canvas/work-items';

import { CONFIG, MEMBERS, PROJECT, installFetch, renderWorkspace } from '../helpers/work-items-harness';

const ALL: CanvasAffordances = { placeItems: true, createWorkItems: true, addDependencies: true, tidyUp: true, export: true };

const REFS = {
    refs: [
        {
            id: 'wi-1',
            access: 'read',
            key: 'ISL-1',
            title: 'Write the brief',
            stateName: 'Todo',
            stateCategory: 'UNSTARTED',
            assigneeId: 'u-bob',
            dueDate: '2026-12-20',
            review: null,
        },
        { id: 'wi-gone', access: 'none' },
    ],
};

describe('a work item shape\'s card', () => {
    it('shows the item now for a reader, and "No access" for one the reader may not see', async () => {
        installFetch({ 'GET /work-items/refs': { body: REFS }, 'GET /users/assignable': { body: MEMBERS } });
        renderWorkspace(
            <CanvasItemsProvider ids={['wi-1', 'wi-gone']} readsItems>
                <div data-testid="one">
                    <WorkItemCard workItemId="wi-1" />
                </div>
                <div data-testid="two">
                    <WorkItemCard workItemId="wi-gone" />
                </div>
            </CanvasItemsProvider>,
        );
        const link = await screen.findByRole('link', { name: 'Open ISL-1' });
        expect(link).toHaveAttribute('href', '/t/acme/work-items/wi-1');
        const one = screen.getByTestId('one');
        expect(within(one).getByText('Todo')).toBeInTheDocument();
        expect(await within(one).findByText('Bob Builder')).toBeInTheDocument();
        expect(within(one).getByText('Due 2026-12-20')).toBeInTheDocument();
        expect(within(screen.getByTestId('two')).getByText('No access')).toBeInTheDocument();
    });

    it('reads nothing for a reader of no work items: every card is "No access"', () => {
        const { calls } = installFetch({});
        renderWorkspace(
            <CanvasItemsProvider ids={['wi-1']} readsItems={false}>
                <WorkItemCard workItemId="wi-1" />
            </CanvasItemsProvider>,
        );
        expect(screen.getByText('No access')).toBeInTheDocument();
        expect(calls.filter((c) => c.path.startsWith('/work-items/refs'))).toHaveLength(0);
    });
});

describe('the canvas\'s work item bar', () => {
    const noSelection = { convertible: [], connector: null };
    it('offers only what the server allows', () => {
        installFetch({});
        renderWorkspace(
            <CanvasItemsProvider ids={[]} readsItems>
                <CanvasItemsBar
                    affordances={{ placeItems: true, createWorkItems: false, addDependencies: false, tidyUp: false, export: true }}
                    editable
                    selection={noSelection}
                    onAdd={jest.fn()}
                    onCreate={jest.fn()}
                    onDependency={jest.fn()}
                />
            </CanvasItemsProvider>,
        );
        const bar = screen.getByRole('toolbar', { name: 'Work items on this canvas' });
        expect(within(bar).getByRole('button', { name: 'Add work item' })).toBeEnabled();
        expect(within(bar).queryByRole('button', { name: /Create work items/ })).toBeNull();
        expect(within(bar).queryByRole('button', { name: 'Make it a dependency' })).toBeNull();
    });

    it('waits for shapes to create from and a connector between two readable items', async () => {
        installFetch({ 'GET /work-items/refs': { body: { refs: [REFS.refs[0], { ...REFS.refs[0], id: 'wi-2', key: 'ISL-2' }] } } });
        const onCreate = jest.fn();
        const onDependency = jest.fn();
        const { rerender } = renderWorkspace(
            <CanvasItemsProvider ids={['wi-1', 'wi-2']} readsItems>
                <CanvasItemsBar affordances={ALL} editable selection={noSelection} onAdd={jest.fn()} onCreate={onCreate} onDependency={onDependency} />
            </CanvasItemsProvider>,
        );
        expect(screen.getByRole('button', { name: 'Create work items' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Make it a dependency' })).toBeDisabled();
        rerender(
            <CanvasItemsProvider ids={['wi-1', 'wi-2']} readsItems>
                <CanvasItemsBar
                    affordances={ALL}
                    editable
                    selection={{ convertible: [{ shapeId: 'shape:a', title: 'A' }, { shapeId: 'shape:b', title: 'B' }], connector: { fromItemId: 'wi-1', toItemId: 'wi-2' } }}
                    onAdd={jest.fn()}
                    onCreate={onCreate}
                    onDependency={onDependency}
                />
            </CanvasItemsProvider>,
        );
        fireEvent.click(screen.getByRole('button', { name: 'Create work items (2)' }));
        expect(onCreate).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(screen.getByRole('button', { name: 'Make it a dependency' })).toBeEnabled());
        fireEvent.click(screen.getByRole('button', { name: 'Make it a dependency' }));
        expect(onDependency).toHaveBeenCalledTimes(1);
    });

    it('takes no edit while the canvas is read only', () => {
        installFetch({});
        renderWorkspace(
            <CanvasItemsProvider ids={[]} readsItems>
                <CanvasItemsBar
                    affordances={ALL}
                    editable={false}
                    selection={{ convertible: [{ shapeId: 'shape:a', title: 'A' }], connector: null }}
                    onAdd={jest.fn()}
                    onCreate={jest.fn()}
                    onDependency={jest.fn()}
                />
            </CanvasItemsProvider>,
        );
        expect(screen.getByRole('button', { name: 'Add work item' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Create work items (1)' })).toBeDisabled();
    });
});

describe('"Add work item"', () => {
    it('searches the palette\'s work items and places the ones chosen', async () => {
        installFetch({
            'GET /search': {
                body: {
                    hits: [
                        { type: 'workItem', id: 'wi-1', title: 'Write the brief', subtitle: 'ISL-1' },
                        { type: 'project', id: 'proj-1', title: 'Islands', subtitle: 'ISL' },
                        { type: 'workItem', id: 'wi-2', title: 'Book the room', subtitle: 'ISL-2' },
                    ],
                },
            },
        });
        const onPlace = jest.fn();
        const onClose = jest.fn();
        renderWorkspace(<AddWorkItemDialog room={1} onPlace={onPlace} onClose={onClose} />);
        fireEvent.change(screen.getByRole('textbox', { name: 'Find work items' }), { target: { value: 'bo' } });
        const first = await screen.findByRole('checkbox', { name: 'ISL-1 Write the brief' });
        expect(screen.queryByRole('checkbox', { name: /Islands/ })).toBeNull();
        fireEvent.click(first);
        // The canvas has room for one more: the rest wait.
        expect(screen.getByRole('checkbox', { name: 'ISL-2 Book the room' })).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Place 1 item' }));
        expect(onPlace).toHaveBeenCalledWith(['wi-1']);
        expect(onClose).toHaveBeenCalled();
    });
});

describe('"Create work items"', () => {
    const shapes = [
        { shapeId: 'shape:a', title: 'Write the brief' },
        { shapeId: 'shape:b', title: 'Book the room' },
    ];

    it('sends one create with each shape\'s title, the project, type and state, and hands back the items', async () => {
        const { calls } = installFetch({
            [`GET /projects/${PROJECT}/custom-fields`]: { body: [] },
            [`GET /projects/${PROJECT}/type-fields`]: { body: [] },
            'POST /pages/cv-1/canvas/work-items': {
                status: 201,
                body: {
                    items: [
                        { shapeId: 'shape:a', workItemId: 'wi-1', key: 'ISL-1', title: 'Write the brief' },
                        { shapeId: 'shape:b', workItemId: 'wi-2', key: 'ISL-2', title: 'Book the room, again' },
                    ],
                },
            },
        });
        const onCreated = jest.fn();
        const onClose = jest.fn();
        renderWorkspace(<CreateWorkItemsDialog pageId="cv-1" projectId={PROJECT} shapes={shapes} room={500} onCreated={onCreated} onClose={onClose} />);
        const rows = screen.getAllByRole('textbox', { name: /^Title for/ });
        expect(rows.map((r) => (r as HTMLInputElement).value)).toEqual(['Write the brief', 'Book the room']);
        fireEvent.change(screen.getByRole('textbox', { name: 'Title for 2' }), { target: { value: 'Book the room,   again ' } });
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Create 2 work items' }));
        });
        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        const post = calls.find((c) => c.method === 'POST');
        expect(post?.body).toEqual({
            projectId: PROJECT,
            typeId: 'ty-feature',
            stateId: 'st-todo',
            items: [
                { shapeId: 'shape:a', title: 'Write the brief' },
                { shapeId: 'shape:b', title: 'Book the room, again' },
            ],
        });
        expect(onCreated.mock.calls[0][0].map((i: { key: string }) => i.key)).toEqual(['ISL-1', 'ISL-2']);
        expect(onClose).toHaveBeenCalled();
    });

    it("sends a bill of materials line's row by its key, beside a symbol's by its shape (4.6d)", async () => {
        const { calls } = installFetch({
            [`GET /projects/${PROJECT}/custom-fields`]: { body: [] },
            [`GET /projects/${PROJECT}/type-fields`]: { body: [] },
            'POST /pages/cv-1/canvas/work-items': {
                status: 201,
                body: {
                    items: [
                        { shapeId: 'shape:inv', workItemId: 'wi-1', key: 'ISL-1', title: 'Install INV1' },
                        { line: 'breaker-0a1b2c3d', workItemId: 'wi-2', key: 'ISL-2', title: 'Supply 2 × Breaker' },
                    ],
                },
            },
        });
        const onCreated = jest.fn();
        renderWorkspace(
            <CreateWorkItemsDialog
                pageId="cv-1"
                projectId={PROJECT}
                shapes={[
                    { shapeId: 'shape:inv', title: 'Install INV1' },
                    { line: 'breaker-0a1b2c3d', title: 'Supply 2 × Breaker' },
                ]}
                room={500}
                description="One work item for each row."
                onCreated={onCreated}
                onClose={jest.fn()}
            />,
        );
        expect(screen.getByText('One work item for each row.')).toBeInTheDocument();
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Create 2 work items' }));
        });
        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        expect((calls.find((c) => c.method === 'POST')?.body as { items?: unknown } | undefined)?.items).toEqual([
            { shapeId: 'shape:inv', title: 'Install INV1' },
            { line: 'breaker-0a1b2c3d', title: 'Supply 2 × Breaker' },
        ]);
    });

    it('refuses a type that requires a description, and an empty title, before anything is sent', async () => {
        const { calls } = installFetch({ [`GET /projects/${PROJECT}/custom-fields`]: { body: [] }, [`GET /projects/${PROJECT}/type-fields`]: { body: [] } });
        const config = {
            ...CONFIG,
            fieldSetEntries: [{ typeId: 'ty-feature', projectId: null, builtInField: 'description', customFieldId: null, requirement: 'REQUIRED' as const }],
        };
        renderWorkspace(<CreateWorkItemsDialog pageId="cv-1" projectId={PROJECT} shapes={shapes} room={500} onCreated={jest.fn()} onClose={jest.fn()} />, { config });
        expect(await screen.findByText(/This type requires a description/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Create 2 work items' })).toBeDisabled();
        expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    });

    it('says when the canvas has no room for that many item shapes', () => {
        installFetch({ [`GET /projects/${PROJECT}/custom-fields`]: { body: [] }, [`GET /projects/${PROJECT}/type-fields`]: { body: [] } });
        renderWorkspace(<CreateWorkItemsDialog pageId="cv-1" projectId={PROJECT} shapes={shapes} room={1} onCreated={jest.fn()} onClose={jest.fn()} />);
        expect(screen.getByRole('alert')).toHaveTextContent('This canvas holds at most 500 work item shapes; 1 more fits.');
        expect(screen.getByRole('button', { name: 'Create 2 work items' })).toBeDisabled();
    });

    it('shows the server\'s refusal and keeps the dialog open', async () => {
        installFetch({
            [`GET /projects/${PROJECT}/custom-fields`]: { body: [] },
            [`GET /projects/${PROJECT}/type-fields`]: { body: [] },
            'POST /pages/cv-1/canvas/work-items': { status: 400, body: { error: { code: 'VALIDATION', message: 'Row 2: the title is empty.' } } },
        });
        const onClose = jest.fn();
        renderWorkspace(<CreateWorkItemsDialog pageId="cv-1" projectId={PROJECT} shapes={shapes} room={500} onCreated={jest.fn()} onClose={onClose} />);
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Create 2 work items' }));
        });
        expect(await screen.findByText('Row 2: the title is empty.')).toBeInTheDocument();
        expect(onClose).not.toHaveBeenCalled();
    });
});
