'use client';

/**
 * What a canvas's work items read and write (sub-phase 4.2c; decisions 392
 * to 394; `docs/canvas.md`, "Work items on the canvas"), in the data folder
 * like every other work-item read:
 *
 *   - `useCanvasItemSearch`: "Add work item"'s search, the palette's own
 *     route (`GET /search?q=`, 2.7b), its work-item hits only;
 *   - `useCanvasItemResolver`: a pasted key (`GET /work-items/by-key/:key`)
 *     or a pasted item URL's key or id (the refs read) to an item the person
 *     may see, else `null`;
 *   - `useCanvasItemWrites`: "Create work items" (`POST /pages/:id/canvas/work-items`),
 *     the new rows then read into every mounted list through the cache; and
 *     "Make it a dependency" (the relation route, 3.1c's write).
 *
 * Written fresh for Islestone.
 */
import { useMemo } from 'react';

import { apiGet, apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import type { SearchResponse } from '@/lib/search/types';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import type { WorkItemRef } from '@/lib/work-items/refs';

import { useResolveWorkItemKey } from './use-work-item-refs';
import { useWorkItemCache } from './work-item-cache';

/** One item "Add work item" offers. */
export interface CanvasItemHit {
    id: string;
    key: string;
    title: string;
}

/** The work items `q` finds (at least two characters), as the palette ranks them. */
export function useCanvasItemSearch(q: string): { hits: CanvasItemHit[]; loading: boolean } {
    const query = q.trim();
    const path = query.length >= 2 ? `/search?q=${encodeURIComponent(query)}&limit=10` : null;
    const { data, isLoading } = useTenantSWR<SearchResponse>(path, { keepPreviousData: true });
    const hits = useMemo(
        () => (path ? (data?.hits ?? []).filter((h) => h.type === 'workItem').map((h) => ({ id: h.id, key: h.subtitle ?? '', title: h.title })) : []),
        [data, path],
    );
    return { hits, loading: path !== null && isLoading };
}

/** A pasted key or item id to the item the person may see, or `null`. */
export function useCanvasItemResolver(): { byKey: (key: string) => Promise<string | null>; byId: (id: string) => Promise<string | null> } {
    const apiUrl = useTenantApiUrl();
    const byKey = useResolveWorkItemKey();
    return useMemo(
        () => ({
            byKey,
            async byId(id: string) {
                try {
                    const { refs } = await apiGet<{ refs: WorkItemRef[] }>(apiUrl(`/work-items/refs?ids=${encodeURIComponent(id)}`));
                    return refs.find((r) => r.id === id && r.access === 'read') ? id : null;
                } catch {
                    return null;
                }
            },
        }),
        [apiUrl, byKey],
    );
}

/** "Create work items"' answer: each shape (or, 4.6d, bill of materials line) with the item made from it. */
export interface CanvasCreatedItem {
    shapeId?: string;
    line?: string;
    workItemId: string;
    key: string;
    title: string;
}

export function useCanvasItemWrites(pageId: string) {
    const apiUrl = useTenantApiUrl();
    const cache = useWorkItemCache();
    return useMemo(
        () => ({
            /** One item per shape, all or nothing (decision 393); every mounted list reads the new rows. */
            async createFromShapes(body: Record<string, unknown>): Promise<CanvasCreatedItem[]> {
                const out = await apiSend<{ items: CanvasCreatedItem[] }>('POST', apiUrl(`/pages/${encodeURIComponent(pageId)}/canvas/work-items`), body);
                cache.revalidateLists();
                return out.items;
            },
            /** "Make it a dependency" (decision 394): `fromId` blocks `toId`, through the relation route and its cycle refusal. */
            async addDependency(fromId: string, toId: string): Promise<void> {
                await apiSend('POST', apiUrl(`/work-items/${encodeURIComponent(fromId)}/relations`), { type: 'BLOCKS', toId });
                cache.revalidateTimelines();
                void cache.revalidatePath(`/work-items/${fromId}/relations`);
                void cache.revalidatePath(`/work-items/${toId}/relations`);
            },
        }),
        [apiUrl, cache, pageId],
    );
}
