/**
 * Start an upload: a tus creation (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "The upload path (4.4b)"; owner decision 453). The route reads the length
 * and the metadata (`filename`, `parent`, `workItemId`) itself, reserves the
 * bytes and writes the `FileUpload` row through `startUpload`, then hands the
 * request to tus under that row's id. The key is `work_items.view`; the
 * usecase asks the parent's own write key (`work_items.edit` for an item,
 * `work_items.comment` for a comment's draft, `checklists.record` for a
 * check result's evidence, 4.5b). Cross-site requests are
 * refused; 60 starts an hour per member.
 */
import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { EVIDENCE_UPLOAD_PARENT, finishUpload, startUpload, UPLOAD_PARENTS } from '@/app-layer/usecases/attachment';
import { withApiErrorHandling } from '@/lib/errors/api';
import { badRequest } from '@/lib/errors/types';
import { refuseCrossSite, sessionUserId } from '@/lib/files/http';
import { handleTusCreation, parseTusCreation } from '@/lib/files/tus';
import { requirePermission } from '@/lib/security/permission-middleware';
import { UPLOAD_START_LIMIT } from '@/lib/security/rate-limit';

const UploadMetadataSchema = z.union([
    z.object({
        filename: z.string().min(1).max(1024),
        parent: z.enum(UPLOAD_PARENTS),
        workItemId: z.string().min(1).max(64),
    }),
    // Evidence of a check result (4.5b): the usecase asks `checklists.record`.
    z.object({
        filename: z.string().min(1).max(1024),
        parent: z.literal(EVIDENCE_UPLOAD_PARENT),
        checkResultId: z.string().min(1).max(64),
    }),
]);

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('work_items.view', async (req: NextRequest, _args, ctx) => {
        refuseCrossSite(req);
        const creation = parseTusCreation(req.headers);
        if (!creation) throw badRequest('An upload needs its length and its file name.', { reason: 'UPLOAD_HEADERS_INVALID' });
        const meta = UploadMetadataSchema.safeParse(creation.metadata);
        if (!meta.success) throw badRequest('An upload needs its file name and what it is attached to.', { reason: 'UPLOAD_HEADERS_INVALID' });
        const upload = await startUpload(
            ctx,
            meta.data.parent === EVIDENCE_UPLOAD_PARENT
                ? { parent: meta.data.parent, checkResultId: meta.data.checkResultId, fileName: meta.data.filename, byteCount: creation.byteCount }
                : { parent: meta.data.parent, workItemId: meta.data.workItemId, fileName: meta.data.filename, byteCount: creation.byteCount },
        );
        return handleTusCreation(req, upload.id, () => finishUpload(ctx, upload.id));
    }),
    { rateLimit: { config: UPLOAD_START_LIMIT, scope: 'upload-start', getUserId: sessionUserId } },
);
