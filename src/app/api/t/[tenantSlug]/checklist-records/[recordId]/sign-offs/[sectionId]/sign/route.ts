/**
 * Sign off a section (sub-phase 4.5b; owner decision 473): the named signer,
 * a person, once the section's results are all in and complete
 * (`checklists.view`: a signer need not record; the usecase refuses anyone
 * but the named signer with an audited 403).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { signChecklistRecordSection } from '@/app-layer/usecases/checklist-record';

type Params = { tenantSlug: string; recordId: string; sectionId: string };

export const POST = withApiErrorHandling(
    requirePermission<Params>('checklists.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await signChecklistRecordSection(ctx, params.recordId, params.sectionId));
    }),
);
