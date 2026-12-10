/**
 * "Create work items" from a canvas's shapes (sub-phase 4.2c, decision 393):
 * one item per shape, all or nothing. Key: `work_items.create`; the usecase
 * also asks `pages.edit` on the canvas and `projects.view`.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { createWorkItemsFromCanvas } from '@/app-layer/usecases/canvas-work-items';
import { CreateCanvasWorkItemsSchema } from '@/lib/schemas/canvas';
import { parseJsonBody } from '@/lib/validation/route';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string }>('work_items.create', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, CreateCanvasWorkItemsSchema);
        return jsonResponse(await createWorkItemsFromCanvas(ctx, params.pageId, input), { status: 201 });
    }),
);
