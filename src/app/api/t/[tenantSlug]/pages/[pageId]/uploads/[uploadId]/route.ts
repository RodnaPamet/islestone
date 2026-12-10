/**
 * One page upload's chunks, resume probe and stop (sub-phase 4.4c; tus
 * `PATCH`, `HEAD` and `DELETE`), as `/uploads/:uploadId` for an item's
 * (4.4b), under `pages.view`: each first finds the upload the caller's own,
 * live and of THIS page (`assertOwnUpload` with the page's surface); anything
 * else is the same 404.
 */
import type { NextRequest } from 'next/server';

import { assertOwnUpload, cancelUpload, finishUpload } from '@/app-layer/usecases/attachment';
import { pageUploads } from '@/app-layer/usecases/page-attachment';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { refuseCrossSite, sessionUserId } from '@/lib/files/http';
import { handleTusRequest } from '@/lib/files/tus';
import { requirePermission } from '@/lib/security/permission-middleware';
import { UPLOAD_CHUNK_LIMIT } from '@/lib/security/rate-limit';

type Params = { tenantSlug: string; pageId: string; uploadId: string };

const chunkBudget = { rateLimit: { config: UPLOAD_CHUNK_LIMIT, scope: 'upload-chunk', everyMethod: true, getUserId: sessionUserId } } as const;

export const PATCH = withApiErrorHandling(
    requirePermission<Params>('pages.view', async (req: NextRequest, { params }, ctx) => {
        refuseCrossSite(req);
        await assertOwnUpload(ctx, params.uploadId, new Date(), pageUploads(params.pageId));
        return handleTusRequest(req, () => finishUpload(ctx, params.uploadId));
    }),
    chunkBudget,
);

export const DELETE = withApiErrorHandling(
    requirePermission<Params>('pages.view', async (req: NextRequest, { params }, ctx) => {
        refuseCrossSite(req);
        const outcome = await cancelUpload(ctx, params.uploadId, new Date(), pageUploads(params.pageId));
        if (!outcome.cancelled) return jsonResponse(outcome);
        return new Response(null, { status: 204, headers: { 'Tus-Resumable': '1.0.0' } });
    }),
);

export const HEAD = withApiErrorHandling(
    requirePermission<Params>('pages.view', async (req: NextRequest, { params }, ctx) => {
        await assertOwnUpload(ctx, params.uploadId, new Date(), pageUploads(params.pageId));
        return handleTusRequest(req, async () => {});
    }),
    chunkBudget,
);
