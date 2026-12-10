/**
 * Start an upload on a page: a tus creation (sub-phase 4.4c;
 * docs/porting/maps/4.4.md, "Attachments on items, comments and pages"). The
 * page's own route, so the key is a `pages.*` key: `pages.view` here, and the
 * usecase asks the target's write key (`pages.edit` for the page's files and
 * the images in it, `pages.comment` for a comment's draft). The metadata is
 * `filename` and `target` (`LISTED`, `EMBEDDED` or `COMMENT`); the page is the
 * path's. Cross-site requests are refused; 4.4b's 60 starts an hour per
 * member, shared with the item route.
 */
import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { finishUpload } from '@/app-layer/usecases/attachment';
import { PAGE_UPLOAD_TARGETS, startPageUpload } from '@/app-layer/usecases/page-attachment';
import { withApiErrorHandling } from '@/lib/errors/api';
import { badRequest } from '@/lib/errors/types';
import { refuseCrossSite, sessionUserId } from '@/lib/files/http';
import { handleTusCreation, parseTusCreation } from '@/lib/files/tus';
import { requirePermission } from '@/lib/security/permission-middleware';
import { UPLOAD_START_LIMIT } from '@/lib/security/rate-limit';

const UploadMetadataSchema = z.object({
    filename: z.string().min(1).max(1024),
    target: z.enum(PAGE_UPLOAD_TARGETS),
});

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string }>('pages.view', async (req: NextRequest, { params }, ctx) => {
        refuseCrossSite(req);
        const creation = parseTusCreation(req.headers);
        if (!creation) throw badRequest('An upload needs its length and its file name.', { reason: 'UPLOAD_HEADERS_INVALID' });
        const meta = UploadMetadataSchema.safeParse(creation.metadata);
        if (!meta.success) throw badRequest('An upload needs its file name and where it goes.', { reason: 'UPLOAD_HEADERS_INVALID' });
        const upload = await startPageUpload(ctx, { pageId: params.pageId, target: meta.data.target, fileName: meta.data.filename, byteCount: creation.byteCount });
        return handleTusCreation(req, upload.id, () => finishUpload(ctx, upload.id));
    }),
    { rateLimit: { config: UPLOAD_START_LIMIT, scope: 'upload-start', getUserId: sessionUserId } },
);
