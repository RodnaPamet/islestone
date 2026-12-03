/**
 * The people a page's body has recorded as mentioned (sub-phase 4.1c,
 * decision 354): the person chips' authority, as 2.7d's rows are for
 * comments. A mention node naming anyone else is shown as plain text. Key:
 * `pages.view`, the page's visibility applied.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { getPageMentions } from '@/app-layer/usecases/page-links';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string }>('pages.view', async (_req: NextRequest, { params }, ctx) =>
        jsonResponse(await getPageMentions(ctx, params.pageId)),
    ),
);
