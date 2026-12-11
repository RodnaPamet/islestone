/**
 * The workspace's equipment library (sub-phase 4.6b; owner decision 413;
 * `docs/electrical.md`, "The equipment library").
 *
 *   - GET (`pages.view`): the entries without their values, by kind,
 *     manufacturer and model; `?kind=` one or more kinds, comma-separated
 *     (the inspector's picker asks for the kinds its symbol takes).
 *   - POST (`admin.manage`): add an entry `{ kind, manufacturer, model,
 *     values }`; 409 `EQUIPMENT_EXISTS`, `EQUIPMENT_LIBRARY_FULL`.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { createEquipment, listEquipment } from '@/app-layer/usecases/electrical-equipment';
import { jsonResponse } from '@/lib/api-response';
import { EquipmentInputSchema } from '@/lib/electrical/equipment';
import { isEquipmentKind, type EquipmentKind } from '@/lib/electrical/spec';
import { withApiErrorHandling } from '@/lib/errors/api';
import { badRequest } from '@/lib/errors/types';
import { requirePermission } from '@/lib/security/permission-middleware';
import { parseJsonBody } from '@/lib/validation/route';

function kindsFrom(req: NextRequest): EquipmentKind[] | undefined {
    const raw = req.nextUrl.searchParams.get('kind');
    if (raw === null || raw.trim() === '') return undefined;
    const kinds = raw.split(',').map((k) => k.trim());
    if (kinds.length > 20 || !kinds.every(isEquipmentKind)) throw badRequest('kind names equipment kinds, comma-separated.');
    return kinds as EquipmentKind[];
}

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('pages.view', async (req: NextRequest, _args, ctx) => jsonResponse(await listEquipment(ctx, kindsFrom(req)))),
);

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('admin.manage', async (req: NextRequest, _args, ctx) => {
        const input = await parseJsonBody(req, EquipmentInputSchema);
        return jsonResponse(await createEquipment(ctx, input), { status: 201 });
    }),
);
