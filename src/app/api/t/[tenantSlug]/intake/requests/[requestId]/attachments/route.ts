/**
 * An intake request's files (sub-phase 4.4d; `intake.view`; owner decisions
 * 455 and 456): a verified sender's email attachments and the copies a merge
 * brought, each with its check's state, under the request's visibility.
 */
import type { NextRequest } from 'next/server';

import { listIntakeRequestAttachments } from '@/app-layer/usecases/intake-attachments';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; requestId: string }>('intake.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await listIntakeRequestAttachments(ctx, params.requestId));
    }),
);
