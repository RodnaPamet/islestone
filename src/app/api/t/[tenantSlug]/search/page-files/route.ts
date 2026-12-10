/**
 * GET /api/t/:slug/search/page-files?q=&limit= — pages found by the name of a
 * listed attachment, their own or a page comment's (sub-phase 4.4c; decision
 * 452; `docs/search.md`, "Attachment names (4.4b)" and "Page attachments
 * (4.4c)"). Under `pages.view`: the search function applies the page tree's
 * visibility, and the rows shown are read by id under row-level security.
 * A route of its own beside `/search/pages`, which keeps its statements
 * budget.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { searchPageAttachmentNames } from '@/app-layer/usecases/attachment-search';
import { SearchQuerySchema } from '@/lib/schemas/search';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('pages.view', async (req: NextRequest, _args, ctx) => {
        const { q, limit } = SearchQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        return jsonResponse(await searchPageAttachmentNames(ctx, q ?? '', { perTypeLimit: limit }));
    }),
);
