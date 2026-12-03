/**
 * The work-item chips of a page (sub-phase 4.1c, decision 353): `?ids=` (at
 * most 100, comma-separated), each answered with the item's current key,
 * title, state, assignee, due date and review mark, or "No access" alike for
 * a missing, deleted or invisible item. Key: `work_items.view`.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { badRequest } from '@/lib/errors/types';
import { requirePermission } from '@/lib/security/permission-middleware';
import { WORK_ITEM_REFS_MAX, parseRefIds } from '@/lib/work-items/refs';
import { getWorkItemRefs } from '@/app-layer/usecases/work-item-refs';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('work_items.view', async (req: NextRequest, _args, ctx) => {
        const ids = parseRefIds(req.nextUrl.searchParams.get('ids'), WORK_ITEM_REFS_MAX);
        if (!ids) throw badRequest(`Name at most ${WORK_ITEM_REFS_MAX} work items by id.`, { reason: 'TOO_MANY_REFS' });
        return jsonResponse(await getWorkItemRefs(ctx, ids));
    }),
);
