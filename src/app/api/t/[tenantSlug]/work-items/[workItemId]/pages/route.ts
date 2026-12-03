/**
 * "Mentioned in pages" (sub-phase 4.1c, decision 353): the live pages the
 * caller may read that name the item, newest first, at most 50; none for a
 * caller without `pages.view`. Key: `work_items.view`.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { listPagesMentioningItem } from '@/app-layer/usecases/work-item-refs';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; workItemId: string }>('work_items.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await listPagesMentioningItem(ctx, params.workItemId));
    }),
);
