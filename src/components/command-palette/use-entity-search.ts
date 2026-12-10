'use client';

/* TODO(swr-migration): this file has fetch-on-mount + setState
 * patterns flagged by react-hooks/set-state-in-effect. Each call site
 * carries an inline disable directive; collectively they should
 * migrate to useTenantSWR (Epic 69 shape) so the rule can lift. */

/**
 * Command Palette entity search.
 *
 * One call to the workspace search API, `GET /api/t/<slug>/search?q=`, which
 * owns ranking, per-type caps and the result shape (`@/lib/search/types`),
 * and from sub-phase 4.1f, when the shell registered that the member reads
 * pages (`mayReadPages`), a second one beside it to `GET
 * /api/t/<slug>/search/pages?q=` (the Pages group: titles, bodies and page
 * comments; decision 347). From 4.4b, when it registered that the member
 * reads work items (`mayReadWorkItems`), a third call, `GET
 * /api/t/<slug>/search/files?q=`, finds work items by a listed attachment's
 * name (decision 452): its hits follow the items' and an item the first call
 * already found keeps that hit. The answers are merged in the order they
 * came: each route ranks its own kinds, and the palette groups by kind.
 *
 * ON SINCE SUB-PHASE 2.7b, which shipped the route (work-item titles and
 * keys, project names; docs/search.md). `ENTITY_SEARCH_AVAILABLE` stays as
 * the switch: set false, the hook reports `unavailable` without fetching and
 * the palette hides its entity surface.
 *
 * Characteristics:
 *   - Debounces input (≈180 ms).
 *   - Cancels in-flight requests via AbortController on every
 *     keystroke, so a slow network can't paint stale results.
 *   - Stays inert when the palette opens outside a workspace route
 *     (`/login`, `/tenants`).
 */

import { useEffect, useRef, useState } from 'react';
import type { SearchHit, SearchHitType, SearchResponse } from '@/lib/search/types';

// ─── Public types — kept identical to the original hook ───────────────

export type EntityKind = SearchHitType;

export interface EntitySearchResult {
    id: string;
    kind: EntityKind;
    primary: string;
    secondary?: string;
    badge?: string;
    href: string;
    /** Found in a work item's description, a page's body (4.1f), a comment or (4.4b) an attachment's name, not its title (2.7f). */
    matchedIn?: 'description' | 'body' | 'comment' | 'attachment';
    /** A window of the matched text, for a description, body or comment match; the file's name for an attachment. */
    snippet?: string;
}

export interface EntitySearchState {
    loading: boolean;
    results: EntitySearchResult[];
    disabled: boolean;
    /**
     * Entity search is not offered in this build (`ENTITY_SEARCH_AVAILABLE`).
     * Distinct from `disabled`, which means "outside a workspace": the
     * palette hides its entity surface rather than asking anyone to sign in.
     */
    unavailable: boolean;
    /**
     * The last search did not answer: a non-2xx (a 500, a read-tier 429) or
     * a network failure, of either call. Distinct from an empty answer, so the palette never
     * reports "no results" for a search that never ran (#5309). An abort is
     * neither — a newer query superseded it.
     */
    failed: boolean;
    /**
     * More descriptions and comments (or, 4.4b, attachments' names) matched
     * than the search ranks (owner decision 250, `meta.contentMatchesBounded`):
     * the palette says it is showing recent matches.
     */
    contentMatchesBounded: boolean;
    /** The same for page bodies and page comments (4.1f, `/search/pages`). */
    pageMatchesBounded: boolean;
}

// ─── Tunables ─────────────────────────────────────────────────────────

/**
 * Whether the palette offers entity search: true since sub-phase 2.7b
 * shipped `GET /api/t/<slug>/search`; see the file header.
 */
export const ENTITY_SEARCH_AVAILABLE = true;

const DEBOUNCE_MS = 180;
const MIN_QUERY_LENGTH = 2;

// ─── Adapter — typed `SearchHit` → palette-shaped row ─────────────────

function adaptHit(h: SearchHit): EntitySearchResult {
    return {
        id: h.id,
        kind: h.type,
        primary: h.title,
        secondary: h.subtitle ?? undefined,
        badge: h.badge ?? undefined,
        href: h.href,
        ...(h.matchedIn === 'description' || h.matchedIn === 'body' || h.matchedIn === 'comment' || h.matchedIn === 'attachment' ? { matchedIn: h.matchedIn } : {}),
        ...(h.snippet ? { snippet: h.snippet } : {}),
    };
}

// ─── Pathname → tenant slug ────────────────────────────────────────────

/**
 * Derive the current tenant slug from a pathname. Returns `null`
 * on any non-tenant route, making the search hook inert there.
 */
export function tenantSlugFromPathname(pathname: string | null): string | null {
    if (!pathname) return null;
    const match = pathname.match(/^\/t\/([^/?#]+)/);
    return match?.[1] ?? null;
}

// ─── Hook ──────────────────────────────────────────────────────────────

/** One search call's answer: its payload, or `null` when it did not answer. */
async function fetchSearch(url: string, signal: AbortSignal): Promise<SearchResponse | null> {
    try {
        const res = await fetch(url, { signal, credentials: 'same-origin' });
        return res.ok ? ((await res.json()) as SearchResponse) : null;
    } catch {
        // Network failure, or an abort — which the caller drops.
        return null;
    }
}

export function useEntitySearch(
    query: string,
    tenantSlug: string | null,
    options: { pages?: boolean; files?: boolean } = {},
): EntitySearchState {
    const searchPages = options.pages === true;
    const searchFiles = options.files === true;
    const [state, setState] = useState<EntitySearchState>({
        loading: false,
        results: [],
        disabled: tenantSlug === null,
        unavailable: !ENTITY_SEARCH_AVAILABLE,
        failed: false,
        contentMatchesBounded: false,
        pageMatchesBounded: false,
    });
    // Track requests so a stale debounce doesn't overwrite a fresh
    // result even if AbortController fires after the new request
    // returns. Belt-and-braces alongside the abort signal.
    const seqRef = useRef(0);

    useEffect(() => {
        const unavailable = !ENTITY_SEARCH_AVAILABLE;
        if (tenantSlug === null) {
            // eslint-disable-next-line react-hooks/set-state-in-effect
            setState({ loading: false, results: [], disabled: true, unavailable, failed: false, contentMatchesBounded: false, pageMatchesBounded: false });
            return;
        }
        const trimmed = query.trim();
        if (unavailable || trimmed.length < MIN_QUERY_LENGTH) {
            setState({ loading: false, results: [], disabled: false, unavailable, failed: false, contentMatchesBounded: false, pageMatchesBounded: false });
            return;
        }

        const seq = ++seqRef.current;
        const controller = new AbortController();
        const { signal } = controller;
        const timer = setTimeout(async () => {
            setState((prev) => ({ ...prev, loading: true, disabled: false }));
            const base = `/api/t/${encodeURIComponent(tenantSlug)}/search`;
            const q = `?q=${encodeURIComponent(trimmed)}`;
            const [items, files, pages, pageFiles] = await Promise.all([
                fetchSearch(`${base}${q}`, signal),
                searchFiles ? fetchSearch(`${base}/files${q}`, signal) : Promise.resolve(undefined),
                searchPages ? fetchSearch(`${base}/pages${q}`, signal) : Promise.resolve(undefined),
                // Pages found by a listed file's name (4.4c), for a reader of pages.
                searchPages ? fetchSearch(`${base}/page-files${q}`, signal) : Promise.resolve(undefined),
            ]);
            if (signal.aborted || seq !== seqRef.current) return;

            // An item the first call found by its title or text keeps that hit (4.4b).
            const found = new Set((items?.hits ?? []).map((h) => `${h.type}:${h.id}`));
            const fileHits = (files?.hits ?? []).filter((h) => !found.has(`${h.type}:${h.id}`));
            // A page the Pages group found by its title or text keeps that hit (4.4c).
            const foundPages = new Set((pages?.hits ?? []).map((h) => `${h.type}:${h.id}`));
            const pageFileHits = (pageFiles?.hits ?? []).filter((h) => !foundPages.has(`${h.type}:${h.id}`));
            const answered = [items, files, pages, pageFiles].filter((payload) => payload !== undefined);
            setState({
                loading: false,
                disabled: false,
                unavailable: false,
                results: [...(items?.hits ?? []), ...fileHits, ...(pages?.hits ?? []), ...pageFileHits].map(adaptHit),
                failed: answered.some((payload) => payload === null),
                contentMatchesBounded: items?.meta?.contentMatchesBounded === true || files?.meta?.contentMatchesBounded === true,
                pageMatchesBounded: pages?.meta?.contentMatchesBounded === true || pageFiles?.meta?.contentMatchesBounded === true,
            });
        }, DEBOUNCE_MS);

        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [query, tenantSlug, searchPages, searchFiles]);

    return state;
}

// Exported for tests so they can assert against the same bounds.
export const __SEARCH_TUNING__ = {
    DEBOUNCE_MS,
    MIN_QUERY_LENGTH,
};
