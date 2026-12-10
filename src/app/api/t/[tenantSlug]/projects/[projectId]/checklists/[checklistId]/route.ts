/**
 * Save one of a project's checklists as a new version (sub-phase 4.5a; owner
 * decisions 467 and 468; `checklists.manage`), naming the version it was
 * based on in `If-Match` (428 without, 409 `VERSION_CONFLICT` when it moved).
 * Another scope's checklist is a 404 here; reads go through
 * `GET /checklists/:id`.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { requirePermission } from '@/lib/security/permission-middleware';
import { saveChecklistVersion } from '@/app-layer/usecases/checklist';
import { ChecklistContentSchema } from '@/lib/schemas/checklist';
import { parseJsonBody } from '@/lib/validation/route';

export const PUT = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; projectId: string; checklistId: string }>('checklists.manage', async (req: NextRequest, { params }, ctx) => {
        const expected = expectedVersionFrom(req);
        const input = await parseJsonBody(req, ChecklistContentSchema);
        return jsonResponse(await saveChecklistVersion(ctx, params.projectId, params.checklistId, input, expected));
    }),
);
