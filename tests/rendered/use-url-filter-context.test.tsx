/**
 * `useUrlFilterContext` takes a list's first filters from the router, not
 * from the address bar (issue #126).
 *
 * On a client-side navigation Next.js writes the new address when the
 * navigation commits, after the new page's first render. The mirrored
 * `useFilterContext` reads `window.location.search` in that render, so it
 * read the page being left: the roadmap's "Open the timeline of <initiative>"
 * opened Work items with `?initiativeId=…` in the address and no filter in
 * the read. These tests hold the address bar on the page being left while
 * the router names the new one.
 */
import { act, render, screen } from '@testing-library/react';
import * as React from 'react';

const replace = jest.fn();
let routerSearch = '';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace, back: jest.fn(), forward: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/work-items',
    useSearchParams: () => new URLSearchParams(routerSearch),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { CheckCircle } from 'lucide-react';

import { createFilterDefs, useFilterContext } from '@/components/ui/filter';
import { useUrlFilterContext } from '@/lib/filters/use-url-filter-context';

const { filters: defs, filterKeys } = createFilterDefs({
    initiativeId: { label: 'Initiative', icon: CheckCircle, options: [{ value: 'init1', label: 'New quay' }] },
    status: { label: 'Status', icon: CheckCircle, options: [{ value: 'A', label: 'A' }] },
});

function Probe({ hook }: { hook: 'seam' | 'mirrored' }) {
    const seam = hook === 'seam';
    // One hook per mounted probe: the choice never changes for a mounted component.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const ctx = seam ? useUrlFilterContext(defs, filterKeys) : useFilterContext(defs, filterKeys, { syncUrl: true });
    return (
        <>
            <output data-testid="state">{JSON.stringify(ctx.state)}</output>
            <output data-testid="search">{ctx.search}</output>
        </>
    );
}

/** The address bar still shows the page being left. */
function leaving(search: string) {
    window.history.replaceState(null, '', `/t/acme/roadmap${search}`);
}

describe('useUrlFilterContext', () => {
    beforeEach(() => {
        replace.mockClear();
    });

    it('reads the first filters from the router while the address bar still shows the page being left', () => {
        leaving('?status=A');
        routerSearch = 'layout=timeline&initiativeId=init1';
        render(<Probe hook="seam" />);
        expect(JSON.parse(screen.getByTestId('state').textContent ?? '')).toEqual({ initiativeId: ['init1'] });
        // Nothing changed, so nothing is written to the address.
        expect(replace).not.toHaveBeenCalled();
    });

    it('the mirrored hook alone reads the page being left (what the seam is for)', () => {
        leaving('?status=A');
        routerSearch = 'layout=timeline&initiativeId=init1';
        render(<Probe hook="mirrored" />);
        expect(JSON.parse(screen.getByTestId('state').textContent ?? '')).toEqual({ status: ['A'] });
    });

    it("takes the search from the router too, dropping the left page's", async () => {
        leaving('?q=harbour');
        routerSearch = 'initiativeId=init1';
        await act(async () => {
            render(<Probe hook="seam" />);
        });
        expect(screen.getByTestId('search').textContent).toBe('');

        leaving('');
        routerSearch = 'q=crane';
        await act(async () => {
            render(<Probe hook="seam" />);
        });
        expect(screen.getAllByTestId('search')[1].textContent).toBe('crane');
    });

    it('a full page load reads the same from both (the address bar is the router)', () => {
        window.history.replaceState(null, '', '/t/acme/work-items?status=A&q=crane');
        routerSearch = 'status=A&q=crane';
        render(<Probe hook="seam" />);
        expect(JSON.parse(screen.getByTestId('state').textContent ?? '')).toEqual({ status: ['A'] });
        expect(screen.getByTestId('search').textContent).toBe('crane');
        expect(replace).not.toHaveBeenCalled();
    });
});
