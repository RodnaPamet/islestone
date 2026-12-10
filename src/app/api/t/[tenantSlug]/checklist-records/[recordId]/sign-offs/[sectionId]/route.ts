/**
 * Name the signer of a section's sign-off (sub-phase 4.5b; owner decision
 * 473): the person who started the record or a workspace admin
 * (`checklists.record`; the usecase refuses anyone else with an audited 403).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { nameChecklistRecordSigner } from '@/app-layer/usecases/checklist-record';
import { NameChecklistRecordSignerSchema } from '@/lib/schemas/checklist-record';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; recordId: string; sectionId: string };

export const PUT = withApiErrorHandling(
    requirePermission<Params>('checklists.record', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, NameChecklistRecordSignerSchema);
        return jsonResponse(await nameChecklistRecordSigner(ctx, params.recordId, params.sectionId, input.signerUserId));
    }),
);
