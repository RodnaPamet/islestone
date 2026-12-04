/**
 * Page search, the command palette's Pages group (sub-phase 4.1f; decision
 * 347; docs/search.md, "Pages (4.1f)").
 *
 * GET /api/t/[tenantSlug]/search/pages?q=<query>[&limit=<n>]
 *
 * Returns a `SearchResponse` (`@/lib/search/types`) of pages only: by title,
 * body and page comment, ranked, capped, with snippets for the best content
 * hits and `meta.contentMatchesBounded`. Key: `pages.view`. A route of its
 * own beside `/search` (`page-search.ts`'s header says why). The query is
 * never logged. Read-tier rate-limited at the edge, as every tenant GET.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { searchPages } from '@/app-layer/usecases/page-search';
import { SearchQuerySchema } from '@/lib/schemas/search';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('pages.view', async (req: NextRequest, _args, ctx) => {
        const { q, limit } = SearchQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        return jsonResponse(await searchPages(ctx, q ?? '', { perTypeLimit: limit }));
    }),
);
