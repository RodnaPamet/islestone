/**
 * The local store's download (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Downloads and previews"): the bytes behind `?as=download` when the store
 * signs no URL. The token is the signed-in person's, for this attachment,
 * minted within five minutes (`download-token.ts`); the parent's rule is
 * asked again. Always `Content-Disposition: attachment` as
 * `application/octet-stream`, so nothing here ever renders.
 */
import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { readAttachmentContent } from '@/app-layer/usecases/attachment';
import { withApiErrorHandling } from '@/lib/errors/api';
import { fileResponse } from '@/lib/files/http';
import { requirePermission } from '@/lib/security/permission-middleware';

const ContentQuerySchema = z.object({ token: z.string().min(1).max(256) }).strict();

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; attachmentId: string }>('work_items.view', async (req: NextRequest, { params }, ctx) => {
        const { token } = ContentQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        const read = await readAttachmentContent(ctx, params.attachmentId, token);
        if (read.kind !== 'stream') throw new Error('unreachable');
        return fileResponse(read);
    }),
);
