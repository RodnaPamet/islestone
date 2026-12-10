/**
 * The local store's download of a page's file (sub-phase 4.4c; `pages.view`):
 * the token is the person's, for this attachment, five minutes old at most;
 * the page's view rule is asked again.
 */
import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { readAttachmentContent } from '@/app-layer/usecases/attachment';
import { pageFileReads } from '@/app-layer/usecases/page-attachment';
import { withApiErrorHandling } from '@/lib/errors/api';
import { fileResponse } from '@/lib/files/http';
import { requirePermission } from '@/lib/security/permission-middleware';

const ContentQuerySchema = z.object({ token: z.string().min(1).max(256) }).strict();

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string; attachmentId: string }>('pages.view', async (req: NextRequest, { params }, ctx) => {
        const { token } = ContentQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        const read = await readAttachmentContent(ctx, params.attachmentId, token, new Date(), pageFileReads(params.pageId));
        if (read.kind !== 'stream') throw new Error('unreachable');
        return fileResponse(read);
    }),
);
