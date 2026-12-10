/**
 * One version of a checklist, whole (sub-phase 4.5a; decision 468: it never
 * changes). `checklists.view`.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { getChecklistVersion } from '@/app-layer/usecases/checklist';
import { ChecklistVersionNumberSchema } from '@/lib/schemas/checklist';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; checklistId: string; number: string }>('checklists.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await getChecklistVersion(ctx, params.checklistId, ChecklistVersionNumberSchema.parse(params.number)));
    }),
);
