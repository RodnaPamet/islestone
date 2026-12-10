/**
 * The rows read (sub-phase 4.3a, decision 430): `GET /work-items/rows?ids=`,
 * at most 100 ids, each answered with its list row or `{ id, access: 'none' }`.
 * The live-updates client reads it once per batch of changed ids.
 */
import type { NextRequest } from 'next/server';

import { getWorkItemRows } from '@/app-layer/usecases/work-item-rows';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { badRequest } from '@/lib/errors/types';
import { requirePermission } from '@/lib/security/permission-middleware';
import { parseRefIds } from '@/lib/work-items/refs';
import { WORK_ITEM_ROWS_MAX } from '@/lib/work-items/rows';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('work_items.view', async (req: NextRequest, _args, ctx) => {
        const ids = parseRefIds(req.nextUrl.searchParams.get('ids'), WORK_ITEM_ROWS_MAX);
        if (ids === null) throw badRequest(`Give at most ${WORK_ITEM_ROWS_MAX} work-item ids.`, { reason: 'TOO_MANY_ROWS' });
        return jsonResponse(await getWorkItemRows(ctx, ids));
    }),
);
