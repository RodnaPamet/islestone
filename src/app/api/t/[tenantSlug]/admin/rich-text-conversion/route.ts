/**
 * Convert this workspace's stored text to rich text now (sub-phase 4.1g;
 * docs/porting/maps/4.1.md, "Converting what exists"; owner decisions 370 and
 * 373).
 *
 *   POST /api/t/:tenantSlug/admin/rich-text-conversion
 *     Audits `RICH_TEXT_CONVERSION_REQUESTED` and enqueues
 *     `rich-text-conversion` for this workspace, run by the worker as the
 *     caller (re-resolved when it runs). 202 with the job id.
 *
 * Gated by `admin.manage`, like the search-index rebuild. The rate limit is
 * `API_KEY_CREATE_LIMIT` (5/hr): a run walks every description and comment.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { requestRichTextConversion } from '@/app-layer/usecases/item-text-conversion';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { API_KEY_CREATE_LIMIT } from '@/lib/security/rate-limit-middleware';

export const POST = withApiErrorHandling(
    requirePermission('admin.manage', async (_req: NextRequest, _routeArgs, ctx) => {
        return jsonResponse(await requestRichTextConversion(ctx), { status: 202 });
    }),
    { rateLimit: { config: API_KEY_CREATE_LIMIT, scope: 'rich-text-conversion' } },
);
