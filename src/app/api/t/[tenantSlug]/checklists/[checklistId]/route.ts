/**
 * One checklist (sub-phase 4.5a; owner decisions 467 and 468). GET reads any
 * checklist the caller sees, either scope, with its current version
 * (`checklists.view`). PUT saves a workspace checklist as a new version
 * (`checklists.manage`; the usecase also asks `admin.manage`), naming the
 * version it was based on in `If-Match` (428 without, 409 `VERSION_CONFLICT`
 * when it moved). A project's checklist is saved under its project's path;
 * here it is a 404.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { requirePermission } from '@/lib/security/permission-middleware';
import { getChecklist, saveChecklistVersion } from '@/app-layer/usecases/checklist';
import { ChecklistContentSchema } from '@/lib/schemas/checklist';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; checklistId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('checklists.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await getChecklist(ctx, params.checklistId));
    }),
);

export const PUT = withApiErrorHandling(
    requirePermission<Params>('checklists.manage', async (req: NextRequest, { params }, ctx) => {
        const expected = expectedVersionFrom(req);
        const input = await parseJsonBody(req, ChecklistContentSchema);
        return jsonResponse(await saveChecklistVersion(ctx, null, params.checklistId, input, expected));
    }),
);
