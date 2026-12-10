/**
 * Attachment-name search, the command palette's file hits (sub-phase 4.4b;
 * decision 452; docs/search.md, "Attachment names (4.4b)").
 *
 * GET /api/t/[tenantSlug]/search/files?q=<query>[&limit=<n>]
 *
 * Returns a `SearchResponse` of work items found by the name of one of their
 * attachments (`matchedIn: 'attachment'`, the name as the snippet). Key:
 * `projects.view`, as `/search`'s; a caller who does not read work items
 * matches nothing. A route of its own beside `/search`
 * (`attachment-search.ts`'s header says why). The query is never logged.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { searchAttachmentNames } from '@/app-layer/usecases/attachment-search';
import { SearchQuerySchema } from '@/lib/schemas/search';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('projects.view', async (req: NextRequest, _args, ctx) => {
        const { q, limit } = SearchQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        return jsonResponse(await searchAttachmentNames(ctx, q ?? '', { perTypeLimit: limit }));
    }),
);
