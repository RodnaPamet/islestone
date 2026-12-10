'use client';

/**
 * A page's filter context, synced to the URL and first read from the
 * ROUTER's search parameters (`useSearchParams`).
 *
 * The mirrored `useFilterContext` reads its first state from
 * `window.location.search` in a `useState` initialiser. On a full page load
 * that is the page's own URL. On a client-side navigation it need not be:
 * Next.js writes the new URL to the history in an insertion effect of the
 * commit that shows the new page (`HistoryUpdater` in its app router), so a
 * component that first RENDERS in that same commit still reads the previous
 * page's URL. Whether an earlier commit (a `loading.tsx` shell) has already
 * written it depends on how much of the page the router had prefetched when
 * the person clicked. When the page itself renders in the navigation's first
 * commit (its prefetch was complete), a link such as the roadmap's "Open the
 * timeline of <initiative>" (`/work-items?layout=timeline&initiativeId=…`)
 * opened the Work items page with the address right and the filter empty:
 * every item in the workspace, under a URL that says one initiative
 * (issue #126).
 *
 * `useSearchParams` is the router's own state for the page being rendered,
 * on the server, at hydration and on every navigation, so the first state is
 * parsed from it and handed to the mirrored hook as `initialState`. The
 * search text (`q`) has no such option there; a stale one is corrected once,
 * after mount.
 *
 * Every Islestone page that syncs its filters to the URL uses this, never
 * `useFilterContext` with `syncUrl: true` directly
 * (`tests/guards/url-filter-context-seam.test.ts`). Upstream carries the
 * same read; the fix belongs there too, and this seam goes when the mirror
 * brings it.
 *
 * Written fresh for Islestone.
 */
import { useSearchParams } from 'next/navigation';
import { useEffect, useMemo } from 'react';

import { parseUrlToFilterState, useFilterContext, type FilterContextValue, type FilterDef } from '@/components/ui/filter';

export function useUrlFilterContext(filters: FilterDef[], filterKeys: string[]): FilterContextValue {
    const searchParams = useSearchParams();
    // Read by the mirrored hook's initialiser only, so the first render's value is the one that counts.
    const initialState = useMemo(
        () => parseUrlToFilterState(new URLSearchParams(searchParams?.toString() ?? ''), filterKeys),
        [searchParams, filterKeys],
    );
    const ctx = useFilterContext(filters, filterKeys, { syncUrl: true, initialState });

    // Once, after mount (the history holds this page's URL by then): the search text the router rendered with.
    const routerSearch = searchParams?.get('q') ?? '';
    const { setSearch } = ctx;
    useEffect(() => {
        setSearch(routerSearch);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- on mount only: later changes are the person's, through the context
    }, []);

    return ctx;
}
