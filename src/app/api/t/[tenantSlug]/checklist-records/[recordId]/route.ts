/**
 * One record (sub-phase 4.5b). GET reads it with its sections, checks,
 * results, sign-offs and what completion still misses (`checklists.view`);
 * PUT changes its name or its recipient list (`checklists.record`), naming
 * the version it was based on in `If-Match`.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { getChecklistRecord, updateChecklistRecord } from '@/app-layer/usecases/checklist-record';
import { UpdateChecklistRecordSchema } from '@/lib/schemas/checklist-record';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; recordId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('checklists.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await getChecklistRecord(ctx, params.recordId));
    }),
);

export const PUT = withApiErrorHandling(
    requirePermission<Params>('checklists.record', async (req: NextRequest, { params }, ctx) => {
        const expected = expectedVersionFrom(req);
        const input = await parseJsonBody(req, UpdateChecklistRecordSchema);
        return jsonResponse(await updateChecklistRecord(ctx, params.recordId, input, expected));
    }),
);
