/**
 * Settings → Electrical design (sub-phase 4.6a; owner decision 411).
 *
 *   - GET (`admin.view`): whether the workspace offers electrical design, and
 *     the setting's version.
 *   - PUT (`admin.manage`): `{ enabled }`; `If-Match` the version read (409
 *     `VERSION_CONFLICT`); audited `ELECTRICAL_DESIGN_SETTINGS_CHANGED`.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { getElectricalDesignSettings, setElectricalDesignSettings } from '@/app-layer/usecases/electrical-design-settings';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { ElectricalDesignSettingsSchema } from '@/lib/schemas/electrical';
import { requirePermission } from '@/lib/security/permission-middleware';
import { parseJsonBody } from '@/lib/validation/route';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('admin.view', async (_req: NextRequest, _args, ctx) => jsonResponse(await getElectricalDesignSettings(ctx))),
);

export const PUT = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('admin.manage', async (req: NextRequest, _args, ctx) => {
        const input = await parseJsonBody(req, ElectricalDesignSettingsSchema);
        return jsonResponse(await setElectricalDesignSettings(ctx, input, expectedVersionFrom(req)));
    }),
);
