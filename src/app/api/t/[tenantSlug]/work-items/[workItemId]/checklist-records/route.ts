/**
 * The records run against a work item, and the record a failure
 * item was opened from (sub-phase 4.5b). `work_items.view`: a reader who
 * does not read checklists learns only how many there are.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { listWorkItemChecklistRecords } from '@/app-layer/usecases/checklist-record';

type Params = { tenantSlug: string; workItemId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('work_items.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await listWorkItemChecklistRecords(ctx, params.workItemId));
    }),
);
