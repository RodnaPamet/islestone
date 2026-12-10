/**
 * Archive a workspace checklist (sub-phase 4.5a; `checklists.manage`, the usecase
 * also asks `admin.manage`; rule 10: archived and restored, never deleted).
 * A project's checklist is a 404 here.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { archiveChecklist } from '@/app-layer/usecases/checklist';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; checklistId: string }>('checklists.manage', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await archiveChecklist(ctx, null, params.checklistId));
    }),
);
