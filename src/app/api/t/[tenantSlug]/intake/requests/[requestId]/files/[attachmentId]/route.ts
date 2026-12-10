/**
 * Read one of an intake request's files (sub-phase 4.4d; `intake.view`):
 * the request's own attachment, under the request's visibility. As
 * `GET /files/:attachmentId` for an item's (4.4b): `?as=download` answers a
 * five-minute URL (audited `FILE_DOWNLOADED`), `preview` and `thumbnail` are
 * streamed with the sandboxing headers; only an available file is ever
 * served.
 */
import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { readAttachmentFile } from '@/app-layer/usecases/attachment';
import { intakeFileReads } from '@/app-layer/usecases/intake-attachments';
import { withApiErrorHandling } from '@/lib/errors/api';
import { fileResponse } from '@/lib/files/http';
import { requirePermission } from '@/lib/security/permission-middleware';

const ReadQuerySchema = z.object({ as: z.enum(['download', 'preview', 'thumbnail']).default('download') }).strict();

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; requestId: string; attachmentId: string }>('intake.view', async (req: NextRequest, { params }, ctx) => {
        const { as } = ReadQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        const read = await readAttachmentFile(ctx, params.attachmentId, as, new Date(), intakeFileReads(params.requestId));
        if (read.kind === 'redirect') {
            return new Response(null, { status: 302, headers: { Location: read.url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
        }
        return fileResponse(read);
    }),
);
