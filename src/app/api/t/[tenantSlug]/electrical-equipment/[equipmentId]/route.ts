/**
 * One equipment library entry (sub-phase 4.6b; owner decision 413).
 *
 *   - GET (`pages.view`): the entry with its values (picking it, "Update from
 *     library", the Settings editor); 404 `EQUIPMENT_NOT_FOUND`.
 *   - PATCH (`admin.manage`): `{ manufacturer, model, values }`, the kind
 *     fixed; `If-Match` the version read (428 without, 409
 *     `VERSION_CONFLICT`).
 *   - DELETE (`admin.manage`): for good; every drawing keeps what it copied.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { deleteEquipment, getEquipment, updateEquipment } from '@/app-layer/usecases/electrical-equipment';
import { jsonResponse } from '@/lib/api-response';
import { EquipmentUpdateSchema } from '@/lib/electrical/equipment';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { requirePermission } from '@/lib/security/permission-middleware';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; equipmentId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('pages.view', async (_req: NextRequest, { params }, ctx) => jsonResponse(await getEquipment(ctx, params.equipmentId))),
);

export const PATCH = withApiErrorHandling(
    requirePermission<Params>('admin.manage', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, EquipmentUpdateSchema);
        return jsonResponse(await updateEquipment(ctx, params.equipmentId, input, expectedVersionFrom(req)));
    }),
);

export const DELETE = withApiErrorHandling(
    requirePermission<Params>('admin.manage', async (_req: NextRequest, { params }, ctx) => {
        await deleteEquipment(ctx, params.equipmentId);
        return jsonResponse({ deleted: true });
    }),
);
