/**
 * One upload's chunks, resume probe and stop (sub-phase 4.4b; tus `PATCH`,
 * `HEAD` and `DELETE`; docs/porting/maps/4.4.md, "The upload path (4.4b)").
 * Each first finds the upload the caller's own and live (`assertOwnUpload`):
 * anyone else's is the same 404. The last chunk's finish binds the
 * attachment and enqueues the check (`finishUpload`); a stop returns the
 * reservation (`cancelUpload`). Chunks and probes have their own budget (600
 * a minute per member), never the mutation tier's.
 */
import type { NextRequest } from 'next/server';

import { assertOwnUpload, cancelUpload, finishUpload } from '@/app-layer/usecases/attachment';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { refuseCrossSite, sessionUserId } from '@/lib/files/http';
import { handleTusRequest } from '@/lib/files/tus';
import { requirePermission } from '@/lib/security/permission-middleware';
import { UPLOAD_CHUNK_LIMIT } from '@/lib/security/rate-limit';

type Params = { tenantSlug: string; uploadId: string };

const chunkBudget = { rateLimit: { config: UPLOAD_CHUNK_LIMIT, scope: 'upload-chunk', everyMethod: true, getUserId: sessionUserId } } as const;

export const PATCH = withApiErrorHandling(
    requirePermission<Params>('work_items.view', async (req: NextRequest, { params }, ctx) => {
        refuseCrossSite(req);
        await assertOwnUpload(ctx, params.uploadId);
        return handleTusRequest(req, async () => {
            await finishUpload(ctx, params.uploadId);
        });
    }),
    chunkBudget,
);

export const DELETE = withApiErrorHandling(
    requirePermission<Params>('work_items.view', async (req: NextRequest, { params }, ctx) => {
        refuseCrossSite(req);
        const outcome = await cancelUpload(ctx, params.uploadId);
        if (!outcome.cancelled) return jsonResponse(outcome);
        return new Response(null, { status: 204, headers: { 'Tus-Resumable': '1.0.0' } });
    }),
);

export const HEAD = withApiErrorHandling(
    requirePermission<Params>('work_items.view', async (req: NextRequest, { params }, ctx) => {
        await assertOwnUpload(ctx, params.uploadId);
        return handleTusRequest(req, async () => {});
    }),
    chunkBudget,
);
