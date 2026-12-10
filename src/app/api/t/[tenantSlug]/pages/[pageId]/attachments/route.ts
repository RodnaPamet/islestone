/**
 * A page's files (sub-phase 4.4c; `pages.view`): its own listed attachments,
 * its embedded images (each one's state, for the image nodes and the canvas)
 * and whether the caller may attach, asked on the server.
 */
import type { NextRequest } from 'next/server';

import { listPageAttachments } from '@/app-layer/usecases/page-attachment';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string }>('pages.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await listPageAttachments(ctx, params.pageId));
    }),
);
