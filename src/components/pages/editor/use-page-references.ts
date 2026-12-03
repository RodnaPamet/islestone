'use client';

/**
 * The page editor's reads of what a page names (sub-phase 4.1c; decisions
 * 353 and 354): page links' current titles (`GET /pages/refs`) and the people
 * the page has recorded as mentioned (`GET /pages/:id/mentions`). They live
 * beside the editor, which is loaded on demand, so a page's first load does
 * not carry them (decision 481).
 *
 * Written fresh for Islestone.
 */
import { useEffect, useMemo } from 'react';

import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import { PAGE_REFS_MAX, type PageMentionsData, type PageRefData } from '@/lib/pages/types';

export const PAGE_REFERENCE_PATHS = {
    refs: (ids: readonly string[]) => `/pages/refs?ids=${ids.map(encodeURIComponent).join(',')}`,
    mentions: (id: string) => `/pages/${encodeURIComponent(id)}/mentions`,
} as const;

/**
 * The people a page's body has recorded (4.1c, decision 354): a person chip
 * is drawn only for them. A store follows an edit by two to ten seconds, so a
 * mention just typed is read again after each (`expect`): it becomes a chip
 * once the server has recorded it, and stays plain text when it never does.
 */
export function usePageMentions(pageId: string | null, named: readonly string[]): Set<string> {
    const { data, mutate } = useTenantSWR<PageMentionsData>(pageId ? PAGE_REFERENCE_PATHS.mentions(pageId) : null, { keepPreviousData: true });
    const recorded = useMemo(() => new Set(data?.mentions ?? []), [data]);
    const pending = named.some((id) => !recorded.has(id));
    const namedKey = named.join(',');
    useEffect(() => {
        if (!pageId || !pending) return undefined;
        const timers = [3_000, 11_000].map((ms) => setTimeout(() => void mutate(), ms));
        return () => timers.forEach(clearTimeout);
        // A new set of named people schedules the re-reads again.
    }, [mutate, namedKey, pageId, pending]);
    return recorded;
}

/** Page links' chips (4.1c): each id's current title, or `access: 'none'`; the first 100 ids a page names. */
export function usePageRefs(ids: readonly string[]): Map<string, PageRefData> {
    const sorted = useMemo(() => [...new Set(ids)].sort().slice(0, PAGE_REFS_MAX), [ids]);
    const { data } = useTenantSWR<{ refs: PageRefData[] }>(sorted.length > 0 ? PAGE_REFERENCE_PATHS.refs(sorted) : null, { keepPreviousData: true });
    return useMemo(() => new Map((data?.refs ?? []).map((r) => [r.id, r])), [data]);
}
