/**
 * Cancel a Started record (sub-phase 4.5b; owner decision 475): the
 * starter or a workspace admin, with an optional reason, naming the
 * record's version in `If-Match` (`checklists.record`; an audited 403
 * otherwise). A record is never deleted.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { cancelChecklistRecord } from '@/app-layer/usecases/checklist-record';
import { CancelChecklistRecordSchema } from '@/lib/schemas/checklist-record';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; recordId: string };

export const POST = withApiErrorHandling(
    requirePermission<Params>('checklists.record', async (req: NextRequest, { params }, ctx) => {
        const expected = expectedVersionFrom(req);
        const input = await parseJsonBody(req, CancelChecklistRecordSchema);
        return jsonResponse(await cancelChecklistRecord(ctx, params.recordId, input, expected));
    }),
);
