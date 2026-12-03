/**
 * A page conversation's resolution (sub-phase 4.1d, decision 355): resolve
 * or reopen a root comment, anyone who may comment on the page
 * (`pages.comment`).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { resolvePageComment } from '@/app-layer/usecases/page-comment';
import { ResolvePageCommentSchema } from '@/lib/schemas/page';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; pageId: string; commentId: string };

export const PUT = withApiErrorHandling(
    requirePermission<Params>('pages.comment', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, ResolvePageCommentSchema);
        return jsonResponse(await resolvePageComment(ctx, params.pageId, params.commentId, input.resolved));
    }),
);
