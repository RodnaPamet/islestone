/**
 * Import one kind's entries into the equipment library from a CSV the person
 * typed (sub-phase 4.6b; owner decision 413: no shared catalogue, a
 * manufacturer's list typed by the person). POST (`admin.manage`):
 * `{ kind, csv }`; all or nothing (400 `EQUIPMENT_CSV_INVALID` naming each
 * line and column); a row naming an entry already in the library replaces
 * its values; answers `{ created, updated }`.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { importEquipment } from '@/app-layer/usecases/electrical-equipment';
import { jsonResponse } from '@/lib/api-response';
import { EquipmentImportSchema } from '@/lib/electrical/equipment';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { parseJsonBody } from '@/lib/validation/route';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('admin.manage', async (req: NextRequest, _args, ctx) => {
        const input = await parseJsonBody(req, EquipmentImportSchema);
        return jsonResponse(await importEquipment(ctx, input));
    }),
);
