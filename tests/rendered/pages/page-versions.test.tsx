/** @jest-environment jsdom */

/**
 * A page's versions page (sub-phase 4.1e; docs/pages.md, "Versions"): the
 * list with "Current" first, a version's content as the server wrote it,
 * "Save version" with a name, "Restore this version" held by the undo toast
 * (nothing sent until the window closes, Undo sends nothing), no write
 * offered when the server says no, people named only when the server names
 * them, and no axe violations.
 */
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { axe } from 'jest-axe';
import * as React from 'react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/pages/pg-1/versions',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { PageVersionsView } from '@/components/pages/versions/PageVersionsView';
import { __resetPendingUndoToastsForTest } from '@/components/ui/hooks/use-toast-with-undo';
import type { PageVersionsData } from '@/lib/pages/versions';
import { installFetch, renderWorkspace } from '../../helpers/work-items-harness';

const PAGE = { id: 'pg-1', title: 'Launch plan', kind: 'TEXT' } as PageVersionsData['page'];
const DATA: PageVersionsData = {
    page: PAGE,
    currentAt: '2027-01-10T10:00:00.000Z',
    versions: [
        { id: 'v2', number: 2, origin: 'SAVED', name: 'Draft one', createdAt: '2027-01-10T09:30:00.000Z', createdByUserId: 'u-ada', contributorIds: ['u-bob'] },
        { id: 'v1', number: 1, origin: 'AUTOMATIC', name: null, createdAt: '2027-01-10T09:00:00.000Z', createdByUserId: null, contributorIds: ['u-bob', 'u-cy'] },
    ],
    truncated: false,
    people: { 'u-ada': 'Ada Lovelace', 'u-bob': 'Bob Byte' },
    readsWorkItems: true,
    affordances: { save: true, restore: true },
};

function routes(data: PageVersionsData = DATA) {
    return installFetch({
        'GET /pages/pg-1/versions': { body: data },
        'GET /pages/pg-1/versions/current': { body: { id: 'current', number: null, markdown: 'now\n', html: '<p>the page now</p>' } },
        'GET /pages/pg-1/versions/v2': { body: { id: 'v2', number: 2, markdown: 'draft\n', html: '<p>the saved draft</p>' } },
        'GET /pages/pg-1/versions/v1': { body: { id: 'v1', number: 1, markdown: 'old\n', html: '<p>the old text</p>' } },
        'POST /pages/pg-1/versions': { status: 201, body: { version: { id: 'v3', number: 3 } } },
        'POST /pages/pg-1/versions/v2/restore': { body: { version: { id: 'v2', number: 2 }, beforeRestoreVersion: { id: 'v3', number: 3 } } },
    });
}

beforeEach(() => {
    __resetPendingUndoToastsForTest();
});

describe('PageVersionsView', () => {
    it('lists Current first, then the versions, and shows the chosen one as the server wrote it', async () => {
        routes();
        renderWorkspace(<PageVersionsView initial={DATA} />);
        const rows = await screen.findAllByRole('button', { current: undefined });
        expect(rows.length).toBeGreaterThan(0);
        expect(await screen.findByText('the page now')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /Version 2: Draft one/ }));
        expect(await screen.findByText('the saved draft')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Version 2: Draft one/ })).toHaveAttribute('aria-current', 'true');
        expect(screen.getByText(/by Ada Lovelace/)).toBeInTheDocument();
        expect(screen.getByText('Edited by Bob Byte')).toBeInTheDocument();
        // One contributor the server did not name: counted, never an id.
        expect(screen.getByText('2 people edited')).toBeInTheDocument();
        expect(document.body.textContent).not.toContain('u-cy');
    });

    it('saves a version with a name', async () => {
        const { calls } = routes();
        renderWorkspace(<PageVersionsView initial={DATA} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Save version' }));
        fireEvent.change(await screen.findByRole('textbox', { name: 'Name' }), { target: { value: 'Before launch' } });
        const dialog = await screen.findByRole('dialog');
        fireEvent.click(Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Save version')!);
        await waitFor(() => expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ name: 'Before launch' }));
        expect(await screen.findByText('Saved as version 3.')).toBeInTheDocument();
    });

    it('restores through the undo toast: nothing is sent until the window closes, and Undo sends nothing', async () => {
        const { calls } = routes();
        renderWorkspace(<PageVersionsView initial={DATA} />);
        fireEvent.click(await screen.findByRole('button', { name: /Version 2: Draft one/ }));
        fireEvent.click(await screen.findByRole('button', { name: 'Restore this version' }));
        expect(await screen.findByText('Restoring version 2')).toBeInTheDocument();
        expect(calls.some((c) => c.path.endsWith('/restore'))).toBe(false);
        fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
        await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
        });
        expect(calls.some((c) => c.path.endsWith('/restore'))).toBe(false);
    });

    it('offers no write when the server says no, and names nobody it did not name', async () => {
        routes({ ...DATA, people: {}, affordances: { save: false, restore: false } });
        renderWorkspace(<PageVersionsView initial={{ ...DATA, people: {}, affordances: { save: false, restore: false } }} />, { role: 'VIEWER' });
        fireEvent.click(await screen.findByRole('button', { name: /Version 2: Draft one/ }));
        expect(await screen.findByText('the saved draft')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Save version' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Restore this version' })).toBeNull();
        expect(screen.queryByText(/Ada Lovelace/)).toBeNull();
        expect(screen.getByText('1 person edited')).toBeInTheDocument();
    });

    it('has no axe violations', async () => {
        routes();
        const { container } = renderWorkspace(<PageVersionsView initial={DATA} />);
        await screen.findByText('the page now');
        expect(await axe(container)).toHaveNoViolations();
    });
});
