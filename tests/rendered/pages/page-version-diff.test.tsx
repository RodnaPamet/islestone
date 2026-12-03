/** @jest-environment jsdom */

/**
 * `PageVersionDiff` (sub-phase 4.1e; decision 350): a line diff of two
 * versions' Markdown, each side read on demand. Copied from
 * inflect-compliance's `tests/rendered/version-diff.test.tsx` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e and adapted (`PROVENANCE.md`):
 *   - the body's added, removed and unchanged bands carry their test ids and
 *     the changed text;
 *   - two identical sides say there is nothing to compare, by name;
 *   - one side picked twice asks for two different sides;
 *   - fewer than two sides is the empty state;
 *   - the pickers are labelled comboboxes, and the panel has no axe
 *     violations.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import * as React from 'react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/pages/pg-1/versions',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import PageVersionDiff from '@/components/pages/versions/PageVersionDiff';
import { installFetch, renderWorkspace } from '../../helpers/work-items-harness';

const content = (id: string, markdown: string) => ({ body: { id, number: id === 'current' ? null : 1, markdown, html: '' } });

function routes() {
    return installFetch({
        'GET /pages/pg-1/versions/v1': content('v1', 'Line A\n\nLine B\n\nLine C\n'),
        'GET /pages/pg-1/versions/v2': content('v2', 'Line A\n\nLine B-edited\n\nLine C\n\nLine D\n'),
        'GET /pages/pg-1/versions/current': content('current', 'Line A\n\nLine B-edited\n\nLine C\n\nLine D\n'),
    });
}

const OPTIONS = [
    { id: 'current', label: 'Current' },
    { id: 'v2', label: 'Version 2' },
    { id: 'v1', label: 'Version 1' },
];

describe('PageVersionDiff', () => {
    it('shows the added, removed and unchanged lines with their test ids', async () => {
        routes();
        renderWorkspace(<PageVersionDiff pageId="pg-1" options={OPTIONS} fromId="v1" toId="v2" onChange={() => undefined} />);
        const body = await screen.findByTestId('version-diff-body');
        expect(within(body).getAllByTestId('version-diff-removed').length).toBeGreaterThan(0);
        expect(within(body).getAllByTestId('version-diff-added').length).toBeGreaterThan(0);
        expect(within(body).getAllByTestId('version-diff-unchanged').length).toBeGreaterThan(0);
        expect(body.textContent).toContain('Line D');
        expect(body.textContent).toContain('Line B-edited');
        expect(screen.getByRole('combobox', { name: /From/ })).toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: /To/ })).toBeInTheDocument();
    });

    it('says there are no changes between two identical sides, naming them', async () => {
        routes();
        renderWorkspace(<PageVersionDiff pageId="pg-1" options={OPTIONS} fromId="v2" toId="current" onChange={() => undefined} />);
        expect(await screen.findByText('No changes between Version 2 and Current.')).toBeInTheDocument();
        expect(screen.queryByTestId('version-diff-body')).toBeNull();
    });

    it('asks for two different sides when one is picked twice', async () => {
        routes();
        renderWorkspace(<PageVersionDiff pageId="pg-1" options={OPTIONS} fromId="v1" toId="v1" onChange={() => undefined} />);
        expect(await screen.findByText('Pick two different versions to see what changed.')).toBeInTheDocument();
        expect(screen.queryByTestId('version-diff-body')).toBeNull();
    });

    it('needs two sides', () => {
        routes();
        renderWorkspace(<PageVersionDiff pageId="pg-1" options={[OPTIONS[0]!]} fromId="current" toId="current" onChange={() => undefined} />);
        expect(screen.getByTestId('version-diff-empty')).toHaveTextContent('Compare needs two versions');
    });

    it('has no axe violations', async () => {
        routes();
        const { container } = renderWorkspace(<PageVersionDiff pageId="pg-1" options={OPTIONS} fromId="v1" toId="v2" onChange={() => undefined} />);
        await screen.findByTestId('version-diff-body');
        await waitFor(async () => expect(await axe(container)).toHaveNoViolations());
    });
});
