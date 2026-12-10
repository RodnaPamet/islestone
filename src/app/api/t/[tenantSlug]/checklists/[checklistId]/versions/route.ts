/**
 * A checklist's versions, newest first (sub-phase 4.5a; decision 468; read
 * only): number, name, hash, sizes, who saved it and when. `checklists.view`.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { listChecklistVersions } from '@/app-layer/usecases/checklist';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; checklistId: string }>('checklists.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await listChecklistVersions(ctx, params.checklistId));
    }),
);
