/**
 * "Allow this file" (sub-phase 4.4c; owner decisions 462 and 520): an Owner
 * lifts the hold on a page's or a page comment's quarantined or unchecked file, with a reason of at
 * least ten characters. `admin.tenant_lifecycle` (OWNER-only), a person's
 * act; the `FILE_ALLOWED` audit entry is written before the file changes.
 */
import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { allowHeldFile } from '@/app-layer/usecases/file-allow';
import { pageFileReads } from '@/app-layer/usecases/page-attachment';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { ALLOW_REASON_MAX } from '@/lib/files/attachments';
import { requirePermission } from '@/lib/security/permission-middleware';
import { parseJsonBody } from '@/lib/validation/route';

const AllowFileSchema = z.object({ reason: z.string().min(1).max(ALLOW_REASON_MAX * 4) }).strict();

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string; attachmentId: string }>('admin.tenant_lifecycle', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, AllowFileSchema);
        return jsonResponse(await allowHeldFile(ctx, params.attachmentId, input, {scope: pageFileReads(params.pageId) }));
    }),
);
