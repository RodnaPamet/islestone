/**
 * Read an attachment's file (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Downloads and previews"; owner decisions 455 to 459). `?as=download`
 * answers a redirect to a URL that lives five minutes: a signed URL to the
 * store (S3), or the app's own token route (the local store), and is audited
 * `FILE_DOWNLOADED`. `?as=preview` and `?as=thumbnail` stream an image's
 * stripped copy or a PDF from the app with the served-file headers. The key
 * is `work_items.view`; the usecase asks the attachment's parent, and a file
 * that is not available is never served (409 `FILE_CHECKING`, 403
 * `FILE_HELD`).
 */
import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { readAttachmentFile } from '@/app-layer/usecases/attachment';
import { withApiErrorHandling } from '@/lib/errors/api';
import { fileResponse } from '@/lib/files/http';
import { requirePermission } from '@/lib/security/permission-middleware';

const ReadQuerySchema = z.object({ as: z.enum(['download', 'preview', 'thumbnail']).default('download') }).strict();

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; attachmentId: string }>('work_items.view', async (req: NextRequest, { params }, ctx) => {
        const { as } = ReadQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        const read = await readAttachmentFile(ctx, params.attachmentId, as);
        if (read.kind === 'redirect') {
            return new Response(null, { status: 302, headers: { Location: read.url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
        }
        return fileResponse(read);
    }),
);
