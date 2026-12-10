/**
 * A work item's own attachments (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Attachments on items, comments and pages"): the item detail's section,
 * with whether the caller may attach (`viewer.attach`, asked on the server).
 * Read under `work_items.view` and the item's visibility.
 */
import type { NextRequest } from 'next/server';

import { listWorkItemAttachments } from '@/app-layer/usecases/attachment';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; workItemId: string }>('work_items.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await listWorkItemAttachments(ctx, params.workItemId));
    }),
);
