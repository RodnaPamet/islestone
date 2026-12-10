/**
 * Search over attachments' names, the command palette's file hits (sub-phase
 * 4.4b; owner decision 452; ADR 0008 as amended; docs/search.md,
 * "Attachment names (4.4b)").
 *
 * GET /api/t/:slug/search/files?q= answers work items found by the name of
 * one of their live, listed attachments, or of a live comment's: each item
 * once, by its best attachment (`SearchVectorRepository.matchAttachmentNames`, decision 245's
 * pattern with decision 250's bound), `matchedIn: 'attachment'` and the
 * file's name as the snippet, decrypted under the same visibility and never
 * stored. A caller who does not read work items matches nothing.
 *
 * A route of its own beside `/search`, as the Pages group is (4.1f): `/search`
 * keeps its statements budget of 6, which only goes down. The palette drops a
 * file hit for an item `/search` already found. The query is never logged
 * and is always a bind parameter.
 *
 * Written fresh for Islestone, on `page-search.ts`'s shape.
 */
import { formatKey } from '../domain/work-item-key';
import { assertCanReadWorkConfig } from '../policies/work-config.policies';
import { mayReadWorkItems } from '../policies/work-item.policies';
import { visibleProjects } from '../policies/project-visibility';
import { SearchVectorRepository } from '../repositories/SearchVectorRepository';
import { PageRepository } from '../repositories/PageRepository';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import { assertCanReadPages } from '../policies/page.policies';
import type { RequestContext } from '../types';
import { clampPerTypeLimit } from './search';
import { runInTenantReadContext } from '@/lib/db-context';
import { tenantPagePath } from '@/lib/pages/paths';
import { normaliseSearchQuery } from '@/lib/search/query';
import { capPerType, computeContentScore, sortHits } from '@/lib/search/rank';
import { buildSnippet } from '@/lib/search/snippet';
import { MIN_QUERY_LENGTH, SEARCH_TYPE_DEFAULTS, type SearchHit, type SearchResponse } from '@/lib/search/types';

export async function searchAttachmentNames(ctx: RequestContext, rawQuery: string, options: { perTypeLimit?: number } = {}): Promise<SearchResponse> {
    assertCanReadWorkConfig(ctx);
    const limit = clampPerTypeLimit(options.perTypeLimit);
    const query = normaliseSearchQuery(rawQuery);
    if (query.length < MIN_QUERY_LENGTH || !mayReadWorkItems(ctx)) return emptyResponse(query, limit);

    const slug = ctx.tenantSlug ?? '';
    return runInTenantReadContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const found = await SearchVectorRepository.matchAttachmentNames(db, ctx, v, query, limit * 3);
        if (found.matches.length === 0) return { ...emptyResponse(query, limit), meta: { ...emptyResponse(query, limit).meta, contentMatchesBounded: found.bounded } };
        const [rows, names] = await Promise.all([
            WorkItemRepository.findSearchRows(db, ctx, v, found.matches.map((m) => m.workItemId)),
            SearchVectorRepository.attachmentNameTexts(db, ctx, found.matches.map((m) => m.attachmentId)),
        ]);
        const rowsById = new Map(rows.map((r) => [r.id, r] as const));
        const nameById = new Map(names.map((n) => [n.id, n.fileName] as const));
        // A row or a name that vanished between the match and the read is dropped.
        const hits: SearchHit[] = found.matches.flatMap((match) => {
            const row = rowsById.get(match.workItemId);
            const name = nameById.get(match.attachmentId);
            if (!row || name === undefined) return [];
            const key = formatKey(row.keyPrefix, row.number);
            return [
                {
                    type: 'workItem' as const,
                    id: row.id,
                    title: row.title,
                    subtitle: key,
                    badge: null,
                    href: `/t/${slug}/work-items/${encodeURIComponent(key)}`,
                    score: computeContentScore(match.rank),
                    ...SEARCH_TYPE_DEFAULTS.workItem,
                    matchedIn: 'attachment' as const,
                    snippet: buildSnippet(name, query),
                },
            ];
        });
        const { kept, perTypeCounts, truncated } = capPerType(sortHits(hits), limit, ['workItem']);
        return { hits: kept, meta: { query, perTypeCounts, truncated, perTypeLimit: limit, contentMatchesBounded: found.bounded } };
    });
}

function emptyResponse(query: string, limit: number): SearchResponse {
    return { hits: [], meta: { query, perTypeCounts: { workItem: 0 }, truncated: false, perTypeLimit: limit, contentMatchesBounded: false } };
}

/**
 * `GET /api/t/:slug/search/page-files?q=` (4.4c): pages found by the name of
 * one of their live, listed attachments, or of a live page comment's; each
 * page once, by its best attachment (`matchPageAttachmentNames`, the page
 * tree's visibility), `matchedIn: 'attachment'` and the file's name as the
 * snippet. A route of its own, as `/search/files` is, so `/search/pages`
 * keeps its statements budget; the palette drops a hit for a page the Pages
 * group already found.
 */
export async function searchPageAttachmentNames(ctx: RequestContext, rawQuery: string, options: { perTypeLimit?: number } = {}): Promise<SearchResponse> {
    assertCanReadPages(ctx);
    const limit = clampPerTypeLimit(options.perTypeLimit);
    const query = normaliseSearchQuery(rawQuery);
    const empty: SearchResponse = { hits: [], meta: { query, perTypeCounts: { page: 0 }, truncated: false, perTypeLimit: limit, contentMatchesBounded: false } };
    if (query.length < MIN_QUERY_LENGTH) return empty;
    const slug = ctx.tenantSlug ?? '';
    return runInTenantReadContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const found = await SearchVectorRepository.matchPageAttachmentNames(db, ctx, v, query, limit * 3);
        if (found.matches.length === 0) return { ...empty, meta: { ...empty.meta, contentMatchesBounded: found.bounded } };
        const [rows, names] = await Promise.all([
            PageRepository.findSearchRows(db, ctx, v, found.matches.map((m) => m.pageId)),
            SearchVectorRepository.attachmentNameTexts(db, ctx, found.matches.map((m) => m.attachmentId)),
        ]);
        const rowsById = new Map(rows.map((r) => [r.id, r] as const));
        const nameById = new Map(names.map((n) => [n.id, n.fileName] as const));
        // A row or a name that vanished between the match and the read is dropped.
        const hits: SearchHit[] = found.matches.flatMap((match) => {
            const row = rowsById.get(match.pageId);
            const name = nameById.get(match.attachmentId);
            if (!row || name === undefined) return [];
            return [
                {
                    type: 'page' as const,
                    id: row.id,
                    title: row.title,
                    subtitle: null,
                    badge: null,
                    href: tenantPagePath(slug, row.id),
                    score: computeContentScore(match.rank, 'page'),
                    ...SEARCH_TYPE_DEFAULTS.page,
                    matchedIn: 'attachment' as const,
                    snippet: buildSnippet(name, query),
                },
            ];
        });
        const { kept, perTypeCounts, truncated } = capPerType(sortHits(hits), limit, ['page']);
        return { hits: kept, meta: { query, perTypeCounts, truncated, perTypeLimit: limit, contentMatchesBounded: found.bounded } };
    });
}
