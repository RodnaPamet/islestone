/**
 * The local store's download of an intake request's file (sub-phase 4.4d;
 * `intake.view`): the token is the person's, for this attachment, five
 * minutes old at most; the request's visibility is asked again.
 */
import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { readAttachmentContent } from '@/app-layer/usecases/attachment';
import { intakeFileReads } from '@/app-layer/usecases/intake-attachments';
import { withApiErrorHandling } from '@/lib/errors/api';
import { fileResponse } from '@/lib/files/http';
import { requirePermission } from '@/lib/security/permission-middleware';

const ContentQuerySchema = z.object({ token: z.string().min(1).max(256) }).strict();

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; requestId: string; attachmentId: string }>('intake.view', async (req: NextRequest, { params }, ctx) => {
        const { token } = ContentQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        const read = await readAttachmentContent(ctx, params.attachmentId, token, new Date(), intakeFileReads(params.requestId));
        if (read.kind !== 'stream') throw new Error('unreachable');
        return fileResponse(read);
    }),
);
