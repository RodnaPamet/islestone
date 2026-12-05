/** @jest-environment jsdom */

/**
 * The item detail's page panels, loaded on demand (sub-phase 4.1c; decision
 * 481): "Mentioned in pages and canvases" shows a placeholder while its chunk
 * loads, then the pages and canvases the server answered, grouped by kind
 * (4.2c) and each linked; "Link a page" becomes the page
 * picker; a panel whose chunk fails to load says so in a sentence and leaves
 * the rest of the detail alone. Queries by role.
 */
import { render, screen, within } from '@testing-library/react';
import type * as NextIntl from 'next-intl';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/work-items/ISL-1',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { LazyMentionedInPagesPanel, LazyPageLinkPicker } from '@/components/work-items/detail/lazy-page-panels';
import type * as LazyPanels from '@/components/work-items/detail/lazy-page-panels';

import { installFetch, renderWorkspace } from '../../helpers/work-items-harness';

describe('the item detail\'s page panels (decision 481)', () => {
    it('"Mentioned in pages and canvases" shows a placeholder, then the pages and canvases the server answered, grouped by kind and linked', async () => {
        installFetch({
            'GET /work-items/wi-1/pages': {
                body: {
                    readsPages: true,
                    pages: [
                        { id: 'pg-1', title: 'Release plan', kind: 'TEXT', projectId: null, firstSeenAt: '2026-12-01T10:00:00.000Z' },
                        { id: 'cv-1', title: 'Workshop board', kind: 'CANVAS', projectId: null, firstSeenAt: '2026-12-02T10:00:00.000Z' },
                    ],
                },
            },
        });
        renderWorkspace(<LazyMentionedInPagesPanel workItemId="wi-1" />);
        expect(screen.getByTestId('page-panel-loading')).toBeInTheDocument();
        const panel = await screen.findByRole('region', { name: 'Mentioned in pages and canvases' });
        const pages = screen.getByRole('list', { name: 'Pages' });
        const canvases = screen.getByRole('list', { name: 'Canvases' });
        expect(within(pages).getByRole('link', { name: 'Release plan' })).toHaveAttribute('href', '/t/acme/pages/pg-1');
        expect(within(canvases).getByRole('link', { name: 'Workshop board' })).toHaveAttribute('href', '/t/acme/pages/cv-1');
        expect(within(pages).queryByRole('link', { name: 'Workshop board' })).toBeNull();
        expect(panel).toBeInTheDocument();
        expect(screen.queryByTestId('page-panel-loading')).toBeNull();
    });

    it('shows only the groups that hold something', async () => {
        installFetch({
            'GET /work-items/wi-1/pages': {
                body: { readsPages: true, pages: [{ id: 'cv-1', title: 'Workshop board', kind: 'CANVAS', projectId: null, firstSeenAt: '2026-12-02T10:00:00.000Z' }] },
            },
        });
        renderWorkspace(<LazyMentionedInPagesPanel workItemId="wi-1" />);
        await screen.findByRole('region', { name: 'Mentioned in pages and canvases' });
        expect(screen.getByRole('list', { name: 'Canvases' })).toBeInTheDocument();
        expect(screen.queryByRole('list', { name: 'Pages' })).toBeNull();
    });

    it('"Link a page" loads the page picker', async () => {
        installFetch({});
        renderWorkspace(<LazyPageLinkPicker workItemId="wi-1" />);
        expect((await screen.findAllByRole('combobox', { name: 'Link a page' })).length).toBeGreaterThan(0);
    });

    it('says the panel could not load when its chunk fails, and nothing else breaks', async () => {
        jest.resetModules();
        jest.doMock('@/components/work-items/detail/page-panels', () => {
            throw new Error('chunk failed');
        });
        const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const lazyPanels = require('@/components/work-items/detail/lazy-page-panels') as typeof LazyPanels;
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const { NextIntlClientProvider } = require('next-intl') as typeof NextIntl;
            render(
                <NextIntlClientProvider locale="en">
                    <p>Links</p>
                    <lazyPanels.LazyMentionedInPagesPanel workItemId="wi-1" />
                </NextIntlClientProvider>,
            );
            expect(await screen.findByRole('alert')).toHaveTextContent('The page links could not load. Reload the page to try again.');
            expect(screen.getByText('Links')).toBeInTheDocument();
        } finally {
            errors.mockRestore();
            jest.dontMock('@/components/work-items/detail/page-panels');
        }
    });
});
