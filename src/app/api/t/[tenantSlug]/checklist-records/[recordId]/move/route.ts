/**
 * Move a Started record onto the checklist's newer version (sub-phase
 * 4.5b; owner decision 468): a person, the starter or a workspace admin
 * (`checklists.record`; an audited 403 otherwise), naming the record's
 * version in `If-Match`.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { moveChecklistRecordToVersion } from '@/app-layer/usecases/checklist-record';
import { MoveChecklistRecordSchema } from '@/lib/schemas/checklist-record';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; recordId: string };

export const POST = withApiErrorHandling(
    requirePermission<Params>('checklists.record', async (req: NextRequest, { params }, ctx) => {
        const expected = expectedVersionFrom(req);
        const input = await parseJsonBody(req, MoveChecklistRecordSchema);
        return jsonResponse(await moveChecklistRecordToVersion(ctx, params.recordId, input, expected));
    }),
);
