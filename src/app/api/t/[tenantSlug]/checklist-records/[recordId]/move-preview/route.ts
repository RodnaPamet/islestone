/**
 * What moving a Started record onto a newer version would do (sub-phase
 * 4.5b; owner decision 468): results carried, removed and to answer again,
 * sign-offs carried and withdrawn. Nothing is written (`checklists.record`).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { previewChecklistRecordMove } from '@/app-layer/usecases/checklist-record';
import { MovePreviewQuerySchema } from '@/lib/schemas/checklist-record';

type Params = { tenantSlug: string; recordId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('checklists.record', async (req: NextRequest, { params }, ctx) => {
        const q = MovePreviewQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        return jsonResponse(await previewChecklistRecordMove(ctx, params.recordId, q.to));
    }),
);
