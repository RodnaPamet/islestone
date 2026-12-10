'use client';

/**
 * The one place a work-item change reaches every view that shows the item:
 * the list's loaded pages, each board column's pages, the sub-items table,
 * and the detail (page or sheet). Every view reads through the same hooks
 * (`useWorkItemList`, `useWorkItem`), which keep their data in the one SWR
 * cache; this module is how a mutation writes into it.
 *
 *   - `applyRow(row)` puts a row where it belongs in every loaded list: out of
 *     the lists it no longer matches (a board column it left), into the ones
 *     it now matches at its order (the column it entered), in place where the
 *     client cannot tell (free text, due windows). The server's answer then
 *     replaces the optimistic row, so the server's `sortKey` and `version`
 *     win.
 *   - `removeRow(id)` takes it out of every list (an optimistic delete).
 *   - `revalidateLists()` / `revalidateItem(id)` re-read after a rollback or a
 *     bulk change, so what is on screen is what the server holds.
 *
 * `useSWRInfinite` keeps its pages under a `$inf$` key that SWR's
 * filter-`mutate` skips, so each list registers its own `mutate` here while
 * it is mounted. Registration happens in an effect: nothing runs on the
 * server.
 *
 * Written fresh for Islestone (sub-phase 2.3); it hoists what
 * inflect-compliance's tasks client (`invalidateAllTasks`) and task detail
 * page (`invalidateTaskLists`) each did for their own surface, which the
 * source itself said should be one hook.
 */
import { useMemo } from 'react';
import { useSWRConfig } from 'swr';

import type { WorkItemDetailData, WorkItemPage, WorkItemRow } from '@/lib/work-items/types';
import { placeRowInTimeline, removeRowFromTimeline, withRowDates, type TimelineData, type TimelineDateChange } from '@/lib/work-items/timeline';
import { placeRowInCalendar, removeRowFromCalendar, withCalendarDates, type CalendarResponse } from '@/lib/work-items/calendar';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

import { compareRows, rowBelongs, type WorkItemListFilters } from './list-filters';

export interface RegisteredList {
    filters: WorkItemListFilters;
    /** The list route's tenant-relative path (`/work-items`, or an item's `/sub-items`). */
    path: string;
    /** The loaded pages now, or `undefined` before the first answer (4.3b's placement reads them). */
    pages: () => WorkItemPage[] | undefined;
    /** Apply a change to the list's pages without a refetch. */
    update: (fn: (pages: WorkItemPage[]) => WorkItemPage[]) => void;
    /** Refetch the list's loaded pages. */
    revalidate: () => void;
}

const lists = new Set<RegisteredList>();

/**
 * A mounted timeline (3.1b, `useWorkItemTimeline`). A write places the row in
 * its cached read, and the hook re-runs the scheduling engine over the new
 * answer (decision 418: the read carries no engine result); a row the
 * timeline does not hold, or a bulk change, re-reads it.
 */
export interface RegisteredTimeline {
    /** The list filters the timeline was read with (4.3b: whether a changed row may belong). */
    filters: WorkItemListFilters;
    /** The cached read now, or `undefined` before the first answer. */
    current: () => TimelineData | undefined;
    /** Apply a change to the cached timeline; `fn` answers `null` when it cannot place the change. */
    update: (fn: (current: TimelineData) => TimelineData | null) => void;
    revalidate: () => void;
}

const timelines = new Set<RegisteredTimeline>();

/** Register a mounted timeline; returns the unregister function. */
export function registerWorkItemTimeline(timeline: RegisteredTimeline): () => void {
    timelines.add(timeline);
    return () => {
        timelines.delete(timeline);
    };
}

/**
 * A mounted calendar (3.3a, `useWorkItemCalendar`). A write places the row in
 * its cached copy when it holds it (`placeRowInCalendar`, the list's own
 * `rowBelongs` for its filters); a row it does not hold that may now be due
 * in its window, or a bulk change, re-reads it.
 */
export interface RegisteredCalendar {
    filters: WorkItemListFilters;
    /** The cached read now, or `undefined` before the first answer. */
    current: () => CalendarResponse | undefined;
    /** Apply a change to the cached calendar; `fn` answers `null` when it cannot place the change. */
    update: (fn: (current: CalendarResponse) => CalendarResponse | null) => void;
    revalidate: () => void;
}

const calendars = new Set<RegisteredCalendar>();

/** Register a mounted calendar; returns the unregister function. */
export function registerWorkItemCalendar(calendar: RegisteredCalendar): () => void {
    calendars.add(calendar);
    return () => {
        calendars.delete(calendar);
    };
}

/**
 * A mounted workload read (3.5b, `useWorkload`): a change of assignee, dates,
 * estimate or state moves hours between rows and weeks that only the
 * server's read recomputes, so a work-item write re-reads it, never places
 * a row in it.
 */
export interface RegisteredWorkload {
    revalidate: () => void;
}

const workloads = new Set<RegisteredWorkload>();

/** Register a mounted workload read; returns the unregister function. */
export function registerWorkload(workload: RegisteredWorkload): () => void {
    workloads.add(workload);
    return () => {
        workloads.delete(workload);
    };
}

function revalidateWorkloads(): void {
    for (const workload of workloads) workload.revalidate();
}

/**
 * A mounted refs read (4.1c, `useWorkItemRefs`: a page's chips and embeds):
 * a write of an item it names re-reads it, so a chip shows the current key,
 * title, state and dates in this tab (other tabs on focus, until 4.3).
 */
export interface RegisteredRefs {
    holds: (id: string) => boolean;
    revalidate: () => void;
}

const refReads = new Set<RegisteredRefs>();

/** Register a mounted refs read; returns the unregister function. */
export function registerWorkItemRefs(refs: RegisteredRefs): () => void {
    refReads.add(refs);
    return () => {
        refReads.delete(refs);
    };
}

function revalidateRefsOf(id: string): void {
    for (const refs of refReads) if (refs.holds(id)) refs.revalidate();
}

/** Register a mounted list; returns the unregister function. */
export function registerWorkItemList(list: RegisteredList): () => void {
    lists.add(list);
    return () => {
        lists.delete(list);
    };
}

/**
 * The mounted reads, for the live views' placement (4.3b,
 * `live-work-items.ts`), which writes through each registration's own
 * `update` and `revalidate`.
 */
export function liveSurfaces(): {
    lists: ReadonlySet<RegisteredList>;
    timelines: ReadonlySet<RegisteredTimeline>;
    calendars: ReadonlySet<RegisteredCalendar>;
    refs: ReadonlySet<RegisteredRefs>;
} {
    return { lists, timelines, calendars, refs: refReads };
}

/** The lists mounted now (tests read it). */
export function registeredWorkItemListCount(): number {
    return lists.size;
}

function withoutRow(pages: WorkItemPage[], id: string): { pages: WorkItemPage[]; at: { page: number; index: number } | null; previous: WorkItemRow | null } {
    let at: { page: number; index: number } | null = null;
    let previous: WorkItemRow | null = null;
    const next = pages.map((page, p) => {
        const index = page.items.findIndex((r) => r.id === id);
        if (index === -1) return page;
        at = { page: p, index };
        previous = page.items[index] ?? null;
        return { ...page, items: page.items.filter((r) => r.id !== id) };
    });
    return { pages: next, at, previous };
}

/**
 * The row to place, keeping what only the list's reads carry: a write's
 * answer has no paperclip count (owner decision 517 reads it with the list
 * and the live rows), so the loaded row's count stays until a read brings one.
 */
export function mergeListOnlyParts(row: WorkItemRow, previous: WorkItemRow | null): WorkItemRow {
    if (row.attachmentCount !== undefined || previous?.attachmentCount === undefined) return row;
    return { ...row, attachmentCount: previous.attachmentCount };
}

/**
 * Place `row` in a list's pages (pure). A row that sorts after everything
 * loaded while more pages exist is left for the next page to bring.
 */
export function placeRow(
    pages: WorkItemPage[],
    filters: WorkItemListFilters,
    incoming: WorkItemRow,
    /** What the caller already knows (4.3b: the list route said so); else the client's own rule. */
    belongs: 'yes' | 'no' | 'unknown' = rowBelongs(filters, incoming),
): WorkItemPage[] {
    const { pages: removed, at, previous } = withoutRow(pages, incoming.id);
    const row = mergeListOnlyParts(incoming, previous);
    if (belongs === 'no') return removed;
    // A sort the client cannot evaluate (2.4: due, priority, key, a field…)
    // keeps the row where it was; the next revalidation settles it.
    const clientOrdered = !filters.order || filters.order === 'manual' || filters.order === 'updated';
    if (belongs === 'unknown' || !clientOrdered) {
        if (!at) return removed;
        const { page, index } = at;
        return removed.map((p, i) => (i === page ? { ...p, items: [...p.items.slice(0, index), row, ...p.items.slice(index)] } : p));
    }
    for (let p = 0; p < removed.length; p++) {
        const page = removed[p]!;
        const index = page.items.findIndex((r) => compareRows(filters.order, row, r) < 0);
        if (index !== -1) {
            return removed.map((pg, i) => (i === p ? { ...pg, items: [...pg.items.slice(0, index), row, ...pg.items.slice(index)] } : pg));
        }
    }
    const last = removed[removed.length - 1];
    if (!last) return [{ items: [row], pageInfo: { hasNextPage: false } }];
    if (last.pageInfo.hasNextPage) return removed;
    return removed.map((pg, i) => (i === removed.length - 1 ? { ...pg, items: [...pg.items, row] } : pg));
}

export function removeRowFromPages(pages: WorkItemPage[], id: string): WorkItemPage[] {
    return withoutRow(pages, id).pages;
}

/** The detail's SWR path for an item (tenant-relative). */
export function workItemDetailPath(id: string): string {
    return `/work-items/${encodeURIComponent(id)}`;
}

export interface WorkItemCache {
    applyRow: (row: WorkItemRow, detail?: Partial<WorkItemDetailData>) => void;
    removeRow: (id: string) => void;
    /** Re-read every mounted list, or only those whose filters `match`. */
    revalidateLists: (match?: (filters: WorkItemListFilters) => boolean) => void;
    revalidateItem: (id: string) => Promise<unknown>;
    /** Revalidate one of the item's own reads (comments, watchers, …). */
    revalidatePath: (path: string) => Promise<unknown>;
    /** Write a tenant-relative key directly (the detail's sub-resources). */
    setPath: <T>(path: string, fn: (current: T | undefined) => T | undefined) => Promise<unknown>;
    /** Change every mounted timeline's cached copy (3.1c: a change of dates or a relation's removal, before it is sent). */
    updateTimelines: (fn: (current: TimelineData) => TimelineData | null) => void;
    /** Re-read every mounted timeline (after a refusal, or a change the client cannot place). */
    revalidateTimelines: () => void;
    /**
     * New dates shown in every mounted timeline (the engine re-run there) and
     * calendar (3.3a) at once: a change of dates before it is sent, its undo,
     * and the server's answer.
     */
    placeDates: (changes: readonly TimelineDateChange[]) => void;
    /** Re-read every mounted timeline and calendar (after a refused change of dates). */
    revalidateDated: () => void;
}

export function useWorkItemCache(): WorkItemCache {
    const { mutate, cache } = useSWRConfig();
    const apiUrl = useTenantApiUrl();
    return useMemo<WorkItemCache>(
        () => ({
            applyRow(row, detail) {
                for (const list of lists) list.update((pages) => placeRow(pages, list.filters, row));
                for (const timeline of timelines) timeline.update((current) => placeRowInTimeline(current, row));
                for (const calendar of calendars) calendar.update((current) => placeRowInCalendar(current, row, rowBelongs(calendar.filters, row)));
                revalidateWorkloads();
                revalidateRefsOf(row.id);
                // Only a detail that is loaded: SWR drops an in-flight fetch's
                // answer when its key is mutated after the fetch began, so a
                // write landing while a sheet was still loading left it
                // loading for good.
                const key = apiUrl(workItemDetailPath(row.id));
                if (cache.get(key)?.data === undefined) return;
                void mutate<WorkItemDetailData>(key, (current) => (current ? { ...current, ...row, ...detail } : current), {
                    revalidate: false,
                });
            },
            removeRow(id) {
                for (const list of lists) list.update((pages) => removeRowFromPages(pages, id));
                for (const timeline of timelines) timeline.update((current) => removeRowFromTimeline(current, id));
                for (const calendar of calendars) calendar.update((current) => removeRowFromCalendar(current, id) ?? current);
                revalidateWorkloads();
                revalidateRefsOf(id);
            },
            revalidateLists(match) {
                for (const list of lists) if (!match || match(list.filters)) list.revalidate();
                // A timeline reads its whole scope: any change a list re-reads for may move it.
                for (const timeline of timelines) timeline.revalidate();
                for (const calendar of calendars) calendar.revalidate();
                revalidateWorkloads();
            },
            revalidateItem(id) {
                return mutate(apiUrl(workItemDetailPath(id)));
            },
            revalidatePath(path) {
                return mutate(apiUrl(path));
            },
            setPath<T>(path: string, fn: (current: T | undefined) => T | undefined) {
                // As above: never mark a key whose first read is still in flight.
                if (cache.get(apiUrl(path))?.data === undefined) return Promise.resolve(undefined);
                return mutate<T>(apiUrl(path), fn, { revalidate: false });
            },
            updateTimelines(fn) {
                for (const timeline of timelines) timeline.update(fn);
            },
            revalidateTimelines() {
                for (const timeline of timelines) timeline.revalidate();
            },
            placeDates(changes) {
                for (const timeline of timelines) timeline.update((current) => withRowDates(current, changes));
                for (const calendar of calendars) calendar.update((current) => withCalendarDates(current, changes));
                revalidateWorkloads();
            },
            revalidateDated() {
                for (const timeline of timelines) timeline.revalidate();
                for (const calendar of calendars) calendar.revalidate();
                revalidateWorkloads();
            },
        }),
        [mutate, cache, apiUrl],
    );
}
