/**
 * A page's comments (sub-phase 4.1d; decisions 355 and 356): read them with
 * their recorded mentions (`pages.view`); add a comment or a reply, its text
 * an item-text document (`pages.comment`).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { addPageComment, listPageComments } from '@/app-layer/usecases/page-comment';
import { CreatePageCommentSchema } from '@/lib/schemas/page';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; pageId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('pages.view', async (_req: NextRequest, { params }, ctx) => jsonResponse(await listPageComments(ctx, params.pageId))),
);

export const POST = withApiErrorHandling(
    requirePermission<Params>('pages.comment', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, CreatePageCommentSchema);
        return jsonResponse(await addPageComment(ctx, params.pageId, input), { status: 201 });
    }),
);
