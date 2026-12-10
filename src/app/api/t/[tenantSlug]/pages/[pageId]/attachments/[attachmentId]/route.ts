/**
 * Remove one of a page's own listed attachments (sub-phase 4.4c;
 * `pages.edit`): soft, purged after `ATTACHMENT_PURGE_DAYS`, its name's search
 * vector gone in the same transaction, audited `ATTACHMENT_REMOVED`. An image
 * in the page is never removed here (409 `ATTACHMENT_EMBEDDED`). The browser
 * sends it from the undo toast's action.
 */
import type { NextRequest } from 'next/server';

import { removePageAttachment } from '@/app-layer/usecases/page-attachment';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const DELETE = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string; attachmentId: string }>('pages.edit', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await removePageAttachment(ctx, params.pageId, params.attachmentId));
    }),
);
