/**
 * Checklists (sub-phase 4.5a; owner decision 467). GET lists the workspace's
 * checklists and every visible project's (`?workspace=1`: the workspace's
 * only; `?projectId=`: one project's; `?includeArchived=1`) under
 * `checklists.view`. POST creates a workspace checklist with its version 1
 * under `checklists.manage`; the usecase also asks `admin.manage`. A
 * project's checklists are created under `/projects/:projectId/checklists`.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { createChecklist, listChecklists } from '@/app-layer/usecases/checklist';
import { ChecklistContentSchema, ListChecklistsQuerySchema } from '@/lib/schemas/checklist';
import { parseJsonBody } from '@/lib/validation/route';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('checklists.view', async (req: NextRequest, _args, ctx) => {
        const q = ListChecklistsQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        return jsonResponse(await listChecklists(ctx, { projectId: q.projectId, workspaceOnly: q.workspace === '1', includeArchived: q.includeArchived === '1' }));
    }),
);

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('checklists.manage', async (req: NextRequest, _args, ctx) => {
        const input = await parseJsonBody(req, ChecklistContentSchema);
        return jsonResponse(await createChecklist(ctx, null, input), { status: 201 });
    }),
);
