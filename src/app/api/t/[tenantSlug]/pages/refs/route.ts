/**
 * Page links' chips (sub-phase 4.1c): `?ids=` (at most 100), each answered
 * with the page's current title, or "No access" alike for a missing, deleted
 * or unreadable page. Key: `pages.view`.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { badRequest } from '@/lib/errors/types';
import { requirePermission } from '@/lib/security/permission-middleware';
import { PAGE_REFS_MAX } from '@/lib/pages/types';
import { parseRefIds } from '@/lib/work-items/refs';
import { getPageRefs } from '@/app-layer/usecases/page-links';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('pages.view', async (req: NextRequest, _args, ctx) => {
        const ids = parseRefIds(req.nextUrl.searchParams.get('ids'), PAGE_REFS_MAX);
        if (!ids) throw badRequest(`Name at most ${PAGE_REFS_MAX} pages by id.`, { reason: 'TOO_MANY_REFS' });
        return jsonResponse(await getPageRefs(ctx, ids));
    }),
);
