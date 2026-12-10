/**
 * Checklist records (sub-phase 4.5b; owner decisions 467 and 469). GET
 * lists the records of the projects the caller sees, newest first
 * (`checklists.view`); POST starts one on the checklist's current version
 * (`checklists.record`).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { listChecklistRecords, startChecklistRecord } from '@/app-layer/usecases/checklist-record';
import { ListChecklistRecordsQuerySchema, StartChecklistRecordSchema } from '@/lib/schemas/checklist-record';
import { parseJsonBody } from '@/lib/validation/route';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('checklists.view', async (req: NextRequest, _args, ctx) => {
        const q = ListChecklistRecordsQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        return jsonResponse(await listChecklistRecords(ctx, q));
    }),
);

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('checklists.record', async (req: NextRequest, _args, ctx) => {
        const input = await parseJsonBody(req, StartChecklistRecordSchema);
        return jsonResponse(await startChecklistRecord(ctx, input), { status: 201 });
    }),
);
