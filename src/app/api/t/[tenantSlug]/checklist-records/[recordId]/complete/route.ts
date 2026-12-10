/**
 * Complete a record (sub-phase 4.5b; owner decision 474): a person, only
 * when every check has a complete result and every sign-off is given (zero is
 * never complete), naming the record's version in `If-Match`
 * (`checklists.record`).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { completeChecklistRecord } from '@/app-layer/usecases/checklist-record';

type Params = { tenantSlug: string; recordId: string };

export const POST = withApiErrorHandling(
    requirePermission<Params>('checklists.record', async (req: NextRequest, { params }, ctx) => {
        return jsonResponse(await completeChecklistRecord(ctx, params.recordId, expectedVersionFrom(req)));
    }),
);
