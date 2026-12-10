/**
 * Remove one of a page comment's files (sub-phase 4.4c; `pages.comment`): its
 * author only (decision 53; a refusal past the key is audited). The browser
 * sends it from the undo toast's action.
 */
import type { NextRequest } from 'next/server';

import { removePageCommentAttachment } from '@/app-layer/usecases/page-attachment';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const DELETE = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string; commentId: string; attachmentId: string }>('pages.comment', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await removePageCommentAttachment(ctx, params.pageId, params.commentId, params.attachmentId));
    }),
);
