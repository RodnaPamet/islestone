/**
 * Archive one of a project's checklists (sub-phase 4.5a; `checklists.manage`;
 * rule 10: archived and restored, never deleted). Another scope's checklist
 * is a 404 here.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { archiveChecklist } from '@/app-layer/usecases/checklist';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; projectId: string; checklistId: string }>('checklists.manage', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await archiveChecklist(ctx, params.projectId, params.checklistId));
    }),
);
