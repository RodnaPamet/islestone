/**
 * Remove one of a work item's own attachments (sub-phase 4.4b;
 * `work_items.edit`): soft, purged after `ATTACHMENT_PURGE_DAYS`, its name's
 * search vector gone in the same transaction, audited `ATTACHMENT_REMOVED`.
 * The browser sends it from the undo toast's action.
 */
import type { NextRequest } from 'next/server';

import { removeAttachment } from '@/app-layer/usecases/attachment';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const DELETE = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; workItemId: string; attachmentId: string }>('work_items.edit', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await removeAttachment(ctx, params.workItemId, params.attachmentId));
    }),
);
