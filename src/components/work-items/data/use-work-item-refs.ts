'use client';

/**
 * The work-item chips' read (sub-phase 4.1c; decision 353): one
 * `GET /work-items/refs?ids=` for the ids a page names (at most 100 a read;
 * more are read in further reads of 100), registered with the work-item cache
 * so a write of a named item in this tab re-reads it. "Mentioned in pages"
 * (`GET /work-items/:id/pages`) is read here too, and so is a typed key's
 * item (`GET /work-items/by-key/:key`) for the editor's key chips.
 *
 * Written fresh for Islestone.
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';

import { apiGet } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { WORK_ITEM_REFS_MAX, type MentioningPages, type WorkItemRef } from '@/lib/work-items/refs';

import { usePageSearch } from '@/components/pages/use-pages';

import { useLiveWorkItems } from './use-live-work-items';
import { registerWorkItemRefs } from './work-item-cache';

/** "Link a page" (4.1c): pages by title the caller may read (`GET /pages/search`). */
export const usePageLinkOptions = (q: string) => usePageSearch(q);

/** The refs path for a sorted chunk of ids. */
export function refsPath(ids: readonly string[]): string {
    return `/work-items/refs?ids=${ids.map(encodeURIComponent).join(',')}`;
}

/** The ids, sorted and deduplicated, in chunks of at most 100. */
export function refChunks(ids: readonly string[]): string[][] {
    const sorted = [...new Set(ids)].sort();
    const out: string[][] = [];
    for (let i = 0; i < sorted.length; i += WORK_ITEM_REFS_MAX) out.push(sorted.slice(i, i + WORK_ITEM_REFS_MAX));
    return out;
}

function useRefChunk(ids: readonly string[] | undefined): Map<string, WorkItemRef> {
    const path = ids && ids.length > 0 ? refsPath(ids) : null;
    const { data, mutate } = useTenantSWR<{ refs: WorkItemRef[] }>(path, { keepPreviousData: true });
    const mutateRef = useRef(mutate);
    useEffect(() => {
        mutateRef.current = mutate;
    }, [mutate]);
    useEffect(() => {
        if (!ids || ids.length === 0) return undefined;
        const held = new Set(ids);
        return registerWorkItemRefs({ holds: (id) => held.has(id), revalidate: () => void mutateRef.current() });
    }, [ids]);
    return useMemo(() => new Map((data?.refs ?? []).map((r) => [r.id, r])), [data]);
}

/**
 * Every chip's answer for `ids`, by id; an id not answered yet is absent
 * (the chip shows it loading). Five chunks of 100 are read (4.2c: a canvas
 * holds at most 500 item shapes, decision 389, and a page's projection names
 * at most 500 items, `MAX_PAGE_ITEM_MENTIONS`), so every item a page or
 * canvas can name is read; past that the rest show loading (a bound, not a
 * cut).
 */
export function useWorkItemRefs(ids: readonly string[]): Map<string, WorkItemRef> {
    const chunks = useMemo(() => refChunks(ids), [ids]);
    // Live (4.3b, decision 429: item chips in pages): a chip's item changed, its refs read again.
    useLiveWorkItems(ids.length > 0);
    const a = useRefChunk(chunks[0]);
    const b = useRefChunk(chunks[1]);
    const c = useRefChunk(chunks[2]);
    const d = useRefChunk(chunks[3]);
    const e = useRefChunk(chunks[4]);
    return useMemo(() => new Map([...a, ...b, ...c, ...d, ...e]), [a, b, c, d, e]);
}

/** "Mentioned in pages" of an item: the pages the caller may read that name it. */
export function useMentioningPages(workItemId: string) {
    return useTenantSWR<MentioningPages>(`/work-items/${encodeURIComponent(workItemId)}/pages`);
}

/**
 * The item a typed key names for the caller (`GET /work-items/by-key/:key`),
 * or `null` when it names none the caller may see: the editor turns a known
 * key into a chip (decision 131's grammar, 4.1c).
 */
export function useResolveWorkItemKey(): (key: string) => Promise<string | null> {
    const apiUrl = useTenantApiUrl();
    return useCallback(
        async (key: string) => {
            try {
                const found = await apiGet<{ item?: { id: string } }>(apiUrl(`/work-items/by-key/${encodeURIComponent(key)}`));
                return found.item?.id ?? null;
            } catch {
                return null;
            }
        },
        [apiUrl],
    );
}
