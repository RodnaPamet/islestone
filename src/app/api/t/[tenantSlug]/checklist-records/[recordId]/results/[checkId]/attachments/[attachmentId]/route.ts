/**
 * Remove one evidence file of a check result (sub-phase 4.5b): soft, purged
 * later, only while the record is Started and the result's section is
 * open and not signed (`checklists.record`).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { removeCheckResultEvidence } from '@/app-layer/usecases/checklist-evidence';

type Params = { tenantSlug: string; recordId: string; checkId: string; attachmentId: string };

export const DELETE = withApiErrorHandling(
    requirePermission<Params>('checklists.record', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await removeCheckResultEvidence(ctx, params.recordId, params.checkId, params.attachmentId));
    }),
);
