/**
 * The command palette's entity search, switched on by sub-phase 2.7b
 * (`ENTITY_SEARCH_AVAILABLE`): one call to `GET /api/t/<slug>/search?q=`,
 * whose pre-ranked `SearchHit[]` rows render grouped by type.
 *
 * Copied from inflect-compliance
 * `tests/rendered/command-palette-entity-search.test.tsx` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and edited: the hits
 * are Islestone's two types (work items, projects), the framework case is
 * gone, and a failed search and the switch itself are asserted. `global.fetch`
 * is stubbed to return canned `SearchResponse` payloads. Sub-phase 4.1f adds
 * the Pages group: `/search/pages` beside `/search` for a member the shell
 * registered as reading pages, never otherwise.
 */

import React from 'react';
import { render, fireEvent, act, waitFor } from '@testing-library/react';

import type { SearchHit, SearchResponse } from '@/lib/search/types';

const navigationMock = {
    pathname: '/t/acme/my-work',
    push: jest.fn(),
};
jest.mock('next/navigation', () => ({
    usePathname: () => navigationMock.pathname,
    useRouter: () => ({
        push: (href: string) => navigationMock.push(href),
        replace: jest.fn(),
        back: jest.fn(),
        forward: jest.fn(),
        refresh: jest.fn(),
        prefetch: jest.fn(),
    }),
}));

jest.mock('next-auth/react', () => ({
    signOut: jest.fn(),
    signIn: jest.fn(),
}));

import type { Role } from '@prisma/client';

import { KeyboardShortcutProvider } from '@/lib/hooks/use-keyboard-shortcut';
import { CommandPalette, CommandPaletteProvider, useCommandPalette } from '@/components/command-palette';
import { ENTITY_SEARCH_AVAILABLE } from '@/components/command-palette/use-entity-search';
import { RegisterPaletteWorkspaceAccess } from '@/components/command-palette/workspace-access';
import { getPermissionsForRole } from '@/lib/permissions';
import { TenantProvider } from '@/lib/tenant-context-provider';

import { makeRequestContext } from '../helpers/make-context';

const calls: string[] = [];

function searchResponse(hits: SearchHit[], query: string, contentMatchesBounded = false): SearchResponse {
    return {
        hits,
        meta: {
            query,
            perTypeCounts: {
                workItem: hits.filter((h) => h.type === 'workItem').length,
                project: hits.filter((h) => h.type === 'project').length,
            },
            truncated: false,
            perTypeLimit: 5,
            contentMatchesBounded,
        },
    };
}

const SAMPLE_HITS: SearchHit[] = [
    {
        type: 'workItem',
        id: 'wi-1',
        title: 'Fix the login redirect',
        subtitle: 'ISL-12',
        badge: null,
        href: '/t/acme/work-items/ISL-12',
        score: 61,
        iconKey: 'work-item',
        category: 'Work items',
        matchedIn: 'title',
        snippet: null,
    },
    {
        type: 'project',
        id: 'pr-1',
        title: 'Login revamp',
        subtitle: 'LOG',
        badge: null,
        href: '/t/acme/projects/LOG',
        score: 60,
        iconKey: 'project',
        category: 'Projects',
        matchedIn: 'title',
        snippet: null,
    },
];

/** Page hits (4.1f), answered by `/search/pages`. */
const PAGE_HITS: SearchHit[] = [
    {
        type: 'page',
        id: 'pg-1',
        title: 'Login runbook',
        subtitle: null,
        badge: null,
        href: '/t/acme/pages/pg-1',
        score: 60.5,
        iconKey: 'page',
        category: 'Pages',
        matchedIn: 'title',
        snippet: null,
    },
    {
        type: 'page',
        id: 'pg-2',
        title: 'Release notes',
        subtitle: null,
        badge: null,
        href: '/t/acme/pages/pg-2',
        score: 0.5,
        iconKey: 'page',
        category: 'Pages',
        matchedIn: 'body',
        snippet: '…the login page moved…',
    },
];

function installFetchStub(
    hits: SearchHit[] = SAMPLE_HITS,
    ok = true,
    contentMatchesBounded = false,
    pages: { hits: SearchHit[]; bounded?: boolean; ok?: boolean } = { hits: PAGE_HITS },
    files: { hits: SearchHit[]; bounded?: boolean; ok?: boolean } = { hits: [] },
    pageFiles: { hits: SearchHit[]; bounded?: boolean; ok?: boolean } = { hits: [] },
) {
    (global as unknown as { fetch: jest.Mock }).fetch = jest.fn(async (url: string) => {
        calls.push(url);
        const match = url.match(/[?&]q=([^&]+)/);
        const query = match ? decodeURIComponent(match[1]!) : '';
        if (url.includes('/search/page-files')) return { ok: pageFiles.ok ?? true, json: async () => searchResponse(pageFiles.hits, query, pageFiles.bounded ?? false) };
        if (url.includes('/search/pages')) return { ok: pages.ok ?? true, json: async () => searchResponse(pages.hits, query, pages.bounded ?? false) };
        if (url.includes('/search/files')) return { ok: files.ok ?? true, json: async () => searchResponse(files.hits, query, files.bounded ?? false) };
        return { ok, json: async () => searchResponse(hits, query, contentMatchesBounded) };
    });
}

/** The shell's registration of the member's access (4.1f: whether they read pages). */
function MemberAccess({ role }: { role: Role }) {
    return (
        <TenantProvider
            value={{
                userId: 'u1',
                tenantId: 't1',
                tenantSlug: 'acme',
                tenantName: 'Acme',
                role,
                membershipRole: role,
                permissions: makeRequestContext(role).permissions,
                appPermissions: getPermissionsForRole(role),
            }}
        >
            <RegisterPaletteWorkspaceAccess />
        </TenantProvider>
    );
}

async function typeIntoPalette(value: string) {
    const input = document.querySelector('[data-testid="command-palette-input"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.change(input, { target: { value } });
    // useEntitySearch debounces 180 ms.
    await act(async () => {
        await new Promise((r) => setTimeout(r, 220));
    });
}

function OpenOnMount() {
    const { open } = useCommandPalette();
    React.useEffect(() => {
        open();
    }, [open]);
    return null;
}

function Shell({ role }: { role?: Role } = {}) {
    return (
        <KeyboardShortcutProvider>
            <CommandPaletteProvider>
                {role ? <MemberAccess role={role} /> : null}
                <OpenOnMount />
                <CommandPalette />
            </CommandPaletteProvider>
        </KeyboardShortcutProvider>
    );
}

beforeEach(() => {
    calls.length = 0;
    navigationMock.pathname = '/t/acme/my-work';
    navigationMock.push.mockReset();
    installFetchStub();
});

afterEach(() => {
    delete (global as unknown as { fetch?: unknown }).fetch;
});

describe('CommandPalette — entity search (2.7b)', () => {
    it('is switched on', () => {
        expect(ENTITY_SEARCH_AVAILABLE).toBe(true);
    });

    it('issues exactly one /search request for the workspace in the URL', async () => {
        render(<Shell />);
        await typeIntoPalette('login');
        expect(calls).toEqual(['/api/t/acme/search?q=login']);
    });

    it('does not search below the minimum length', async () => {
        render(<Shell />);
        await typeIntoPalette('l');
        expect(calls).toHaveLength(0);
    });

    it('issues no request outside a workspace route and says why', async () => {
        navigationMock.pathname = '/login';
        render(<Shell />);
        await typeIntoPalette('login');
        expect(calls).toHaveLength(0);
        expect(document.querySelector('[cmdk-empty]')?.textContent).toBe('Search is available after sign-in.');
    });

    it('renders work items and projects under their headings, with the key beside the title', async () => {
        render(<Shell />);
        await typeIntoPalette('login');
        const item = await waitFor(() => {
            const row = document.querySelector('[data-testid="command-palette-result-workItem"]');
            expect(row).not.toBeNull();
            return row!;
        });
        expect(item.textContent).toContain('Fix the login redirect');
        expect(item.textContent).toContain('ISL-12');
        const project = document.querySelector('[data-testid="command-palette-result-project"]')!;
        expect(project.textContent).toContain('Login revamp');
        expect(project.textContent).toContain('LOG');
        const headings = Array.from(document.querySelectorAll('[cmdk-group-heading]')).map((h) => h.textContent);
        expect(headings).toEqual(expect.arrayContaining(['Work items', 'Projects']));
    });

    it('navigates to the hit and closes the palette on select', async () => {
        const { getByTestId, queryByTestId } = render(<Shell />);
        await typeIntoPalette('login');
        const row = await waitFor(() => getByTestId('command-palette-result-workItem'));
        expect(row.getAttribute('data-href')).toBe('/t/acme/work-items/ISL-12');
        fireEvent.click(row);
        expect(navigationMock.push).toHaveBeenCalledWith('/t/acme/work-items/ISL-12');
        await waitFor(() => expect(queryByTestId('command-palette-input')).toBeNull());
    });

    it('says the search failed rather than "no results" when the route does not answer', async () => {
        installFetchStub([], false);
        render(<Shell />);
        await typeIntoPalette('login');
        await waitFor(() => expect(document.querySelector('[cmdk-empty]')?.textContent).toBe('Search failed. Try again in a moment.'));
    });

    it('says where a description or comment hit matched, with its snippet as text (2.7f)', async () => {
        installFetchStub([
            { ...SAMPLE_HITS[0]!, matchedIn: 'title' },
            {
                ...SAMPLE_HITS[0]!,
                id: 'wi-2',
                title: 'Invoices',
                subtitle: 'ISL-13',
                href: '/t/acme/work-items/ISL-13',
                score: 0.6,
                matchedIn: 'comment',
                snippet: '…the <b>login</b> fails after the redirect…',
            },
            { ...SAMPLE_HITS[0]!, id: 'wi-3', title: 'Billing', subtitle: 'ISL-14', href: '/t/acme/work-items/ISL-14', score: 0.55, matchedIn: 'description', snippet: null },
        ]);
        render(<Shell />);
        await typeIntoPalette('login');
        const rows = await waitFor(() => {
            const found = document.querySelectorAll('[data-testid="command-palette-result-workItem"]');
            expect(found).toHaveLength(3);
            return Array.from(found);
        });
        expect(rows[0]!.querySelector('[data-testid="command-palette-result-match"]')).toBeNull();
        expect(rows[1]!.querySelector('[data-testid="command-palette-result-match"]')!.textContent).toBe(
            'In a comment: …the <b>login</b> fails after the redirect…',
        );
        // Rendered as text, never as markup.
        expect(rows[1]!.querySelector('b')).toBeNull();
        expect(rows[2]!.querySelector('[data-testid="command-palette-result-match"]')!.textContent).toBe('In the description');
    });

    it('says it is showing recent matches when the content matches were bounded (decision 250)', async () => {
        installFetchStub(SAMPLE_HITS, true, true);
        const { findByRole } = render(<Shell />);
        await typeIntoPalette('login');
        const note = await findByRole('note');
        expect(note.textContent).toBe(
            'Many descriptions and comments match: showing the best of the most recent ones. Titles and keys are searched in full.',
        );
    });

    it('says nothing about recent matches when every content match was ranked', async () => {
        const { queryByRole, findByTestId } = render(<Shell />);
        await typeIntoPalette('login');
        await findByTestId('command-palette-result-workItem');
        expect(queryByRole('note')).toBeNull();
    });

    it('debounces repeated keystrokes into one request', async () => {
        render(<Shell />);
        const input = document.querySelector('[data-testid="command-palette-input"]') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'lo' } });
        fireEvent.change(input, { target: { value: 'log' } });
        fireEvent.change(input, { target: { value: 'logi' } });
        await act(async () => {
            await new Promise((r) => setTimeout(r, 250));
        });
        expect(calls).toEqual(['/api/t/acme/search?q=logi']);
    });
});

describe('CommandPalette — the Pages group (4.1f)', () => {
    it('searches pages beside the workspace for a member who reads pages, and renders them under Pages', async () => {
        render(<Shell role="MEMBER" />);
        await typeIntoPalette('login');
        expect([...calls].sort()).toEqual(['/api/t/acme/search/files?q=login', '/api/t/acme/search/page-files?q=login', '/api/t/acme/search/pages?q=login', '/api/t/acme/search?q=login']);
        const rows = await waitFor(() => {
            const found = document.querySelectorAll('[data-testid="command-palette-result-page"]');
            expect(found).toHaveLength(2);
            return Array.from(found);
        });
        expect(rows[0]!.textContent).toContain('Login runbook');
        expect(rows[0]!.getAttribute('data-href')).toBe('/t/acme/pages/pg-1');
        expect(rows[1]!.querySelector('[data-testid="command-palette-result-match"]')!.textContent).toBe('In the page: …the login page moved…');
        const headings = Array.from(document.querySelectorAll('[cmdk-group-heading]')).map((h) => h.textContent);
        expect(headings).toEqual(['Work items', 'Pages', 'Projects']);
    });

    it("adds the pages found by a file's name (4.4c), after the pages found otherwise and once each", async () => {
        const byFile = (id: string, title: string): SearchHit => ({ ...PAGE_HITS[0]!, id, title, href: `/t/acme/pages/${id}`, score: 0.4, matchedIn: 'attachment', snippet: 'login-flow.pdf' });
        installFetchStub(SAMPLE_HITS, true, false, { hits: PAGE_HITS }, { hits: [] }, { hits: [byFile('pg-1', 'Login runbook'), byFile('pg-9', 'Site plans')] });
        render(<Shell role="MEMBER" />);
        await typeIntoPalette('login');
        const rows = await waitFor(() => {
            const found = document.querySelectorAll('[data-testid="command-palette-result-page"]');
            expect(found).toHaveLength(3);
            return Array.from(found);
        });
        // pg-1 was found by its title: it keeps that hit; pg-9 is found by its file alone, and says so.
        expect(rows.map((r) => r.getAttribute('data-href'))).toEqual(['/t/acme/pages/pg-1', '/t/acme/pages/pg-2', '/t/acme/pages/pg-9']);
        expect(rows[2]!.querySelector('[data-testid="command-palette-result-match"]')!.textContent).toContain('login-flow.pdf');
    });

    it('never searches pages or file names for a member who may not read them (a guest), nor before the shell registers', async () => {
        render(<Shell role="GUEST" />);
        await typeIntoPalette('login');
        expect(calls).toEqual(['/api/t/acme/search?q=login']);
        expect(document.querySelector('[data-testid="command-palette-result-page"]')).toBeNull();
    });

    it('says it is showing recent page matches when the page content matches were bounded', async () => {
        installFetchStub(SAMPLE_HITS, true, false, { hits: PAGE_HITS, bounded: true });
        const { findByTestId } = render(<Shell role="MEMBER" />);
        await typeIntoPalette('login');
        const note = await findByTestId('command-palette-recent-page-matches');
        expect(note.textContent).toBe('Many page texts and page comments match: showing the best of the most recent ones. Page titles are searched in full.');
    });

    it('still shows what the workspace search answered when the pages route does not answer', async () => {
        installFetchStub(SAMPLE_HITS, true, false, { hits: [], ok: false });
        const { findByTestId } = render(<Shell role="MEMBER" />);
        await typeIntoPalette('login');
        await findByTestId('command-palette-result-workItem');
        expect(document.querySelector('[data-testid="command-palette-result-page"]')).toBeNull();
    });

    it('says the search failed when a route did not answer and nothing was found', async () => {
        installFetchStub([], true, false, { hits: [], ok: false });
        render(<Shell role="MEMBER" />);
        await typeIntoPalette('login');
        await waitFor(() => expect(document.querySelector('[cmdk-empty]')?.textContent).toBe('Search failed. Try again in a moment.'));
    });
});

describe('CommandPalette — attachments\' names (4.4b)', () => {
    const FILE_HIT: SearchHit = {
        ...SAMPLE_HITS[0]!,
        id: 'wi-9',
        title: 'Roof survey',
        subtitle: 'ISL-19',
        href: '/t/acme/work-items/ISL-19',
        score: 0.4,
        matchedIn: 'attachment',
        snippet: 'login_screens.pdf',
    };

    it('finds items by a file name for a member who reads work items, after the items found otherwise and once each', async () => {
        installFetchStub(SAMPLE_HITS, true, false, { hits: [] }, { hits: [FILE_HIT, { ...SAMPLE_HITS[0]!, matchedIn: 'attachment', snippet: 'x.pdf' }] });
        render(<Shell role="VIEWER" />);
        await typeIntoPalette('login');
        expect([...calls].sort()).toEqual(['/api/t/acme/search/files?q=login', '/api/t/acme/search/page-files?q=login', '/api/t/acme/search/pages?q=login', '/api/t/acme/search?q=login']);
        const rows = await waitFor(() => {
            const found = document.querySelectorAll('[data-testid="command-palette-result-workItem"]');
            expect(found).toHaveLength(2);
            return Array.from(found);
        });
        // The item the workspace search found by its title keeps that hit.
        expect(rows[0]!.querySelector('[data-testid="command-palette-result-match"]')).toBeNull();
        expect(rows[1]!.querySelector('[data-testid="command-palette-result-match"]')!.textContent).toBe("In an attached file's name: login_screens.pdf");
    });

    it('says the search failed only when a route it asked did not answer', async () => {
        installFetchStub(SAMPLE_HITS, true, false, { hits: [] }, { hits: [], ok: false });
        render(<Shell role="MEMBER" />);
        await typeIntoPalette('login');
        await waitFor(() => expect(document.querySelectorAll('[data-testid="command-palette-result-workItem"]')).toHaveLength(1));
    });
});
