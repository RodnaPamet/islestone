/**
 * A check's result (sub-phase 4.5b; owner decisions 470 to 472): the value,
 * a remark, and for a failed check a work item opened here or an open one
 * linked (`checklists.record`; opening one also asks `work_items.create`
 * in the usecase). A change names the result's version in `If-Match`; a
 * check's first result names none.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { recordCheckResult } from '@/app-layer/usecases/checklist-record';
import { RecordCheckResultSchema } from '@/lib/schemas/checklist-record';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; recordId: string; checkId: string };

export const PUT = withApiErrorHandling(
    requirePermission<Params>('checklists.record', async (req: NextRequest, { params }, ctx) => {
        const expected = expectedVersionFrom(req);
        const input = await parseJsonBody(req, RecordCheckResultSchema);
        return jsonResponse(await recordCheckResult(ctx, params.recordId, params.checkId, input, expected));
    }),
);
