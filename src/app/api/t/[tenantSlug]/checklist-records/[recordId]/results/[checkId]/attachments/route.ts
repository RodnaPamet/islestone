/**
 * A check result's evidence files (sub-phase 4.5b; owner decision 477), and
 * whether the caller may add one (`checklists.view`). A file is added
 * through `POST /uploads` naming the result.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { listCheckResultEvidence } from '@/app-layer/usecases/checklist-evidence';

type Params = { tenantSlug: string; recordId: string; checkId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('checklists.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await listCheckResultEvidence(ctx, params.recordId, params.checkId));
    }),
);
