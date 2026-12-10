/**
 * A project's own checklists (sub-phase 4.5a; owner decision 467): GET under
 * `checklists.view` (`?includeArchived=1`), POST creates one with its
 * version 1 under `checklists.manage`. An unknown or invisible project is a
 * 404; an archived one is read-only.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { createChecklist, listChecklists } from '@/app-layer/usecases/checklist';
import { ChecklistContentSchema, ListProjectChecklistsQuerySchema } from '@/lib/schemas/checklist';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; projectId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('checklists.view', async (req: NextRequest, { params }, ctx) => {
        const q = ListProjectChecklistsQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        return jsonResponse(await listChecklists(ctx, { projectId: params.projectId, includeArchived: q.includeArchived === '1' }));
    }),
);

export const POST = withApiErrorHandling(
    requirePermission<Params>('checklists.manage', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, ChecklistContentSchema);
        return jsonResponse(await createChecklist(ctx, params.projectId, input), { status: 201 });
    }),
);
