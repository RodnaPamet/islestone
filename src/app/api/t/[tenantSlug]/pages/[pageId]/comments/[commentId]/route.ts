/**
 * One page comment (sub-phase 4.1d): change its text, its author only
 * (`pages.comment`); delete it, its author or a workspace admin, a root with
 * its replies (`pages.comment`; decision 53).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { deletePageComment, editPageComment } from '@/app-layer/usecases/page-comment';
import { EditPageCommentSchema } from '@/lib/schemas/page';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; pageId: string; commentId: string };

export const PATCH = withApiErrorHandling(
    requirePermission<Params>('pages.comment', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, EditPageCommentSchema);
        return jsonResponse(await editPageComment(ctx, params.pageId, params.commentId, input));
    }),
);

export const DELETE = withApiErrorHandling(
    requirePermission<Params>('pages.comment', async (_req: NextRequest, { params }, ctx) => jsonResponse(await deletePageComment(ctx, params.pageId, params.commentId))),
);
