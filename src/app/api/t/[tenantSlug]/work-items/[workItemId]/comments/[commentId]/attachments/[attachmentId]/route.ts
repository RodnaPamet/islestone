/**
 * Remove one of a comment's files (sub-phase 4.4b; `work_items.comment`): its
 * author only (decision 53), never while the comment is the item's marked
 * answer (409 `ANSWER_LOCKED`, decision 113). Soft, as an item's removal is.
 */
import type { NextRequest } from 'next/server';

import { removeCommentAttachment } from '@/app-layer/usecases/attachment';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const DELETE = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; workItemId: string; commentId: string; attachmentId: string }>(
        'work_items.comment',
        async (_req: NextRequest, { params }, ctx) => {
            return jsonResponse(await removeCommentAttachment(ctx, params.workItemId, params.commentId, params.attachmentId));
        },
    ),
);
