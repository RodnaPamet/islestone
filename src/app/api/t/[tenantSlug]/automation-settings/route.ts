/**
 * The workspace's automation execution limits (sub-phase 5.1a; owner
 * decision 622). GET reads them (`automations.view`); PUT sets them
 * (`automations.manage`), lowering the deployment's limits only, optionally
 * on the version named in `If-Match`.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { requirePermission } from '@/lib/security/permission-middleware';
import { getAutomationSettings, setAutomationSettings } from '@/app-layer/usecases/automation-rule';
import { AutomationSettingsSchema } from '@/app-layer/schemas/automation.schemas';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('automations.view', async (_req: NextRequest, _route, ctx) => {
        return jsonResponse(await getAutomationSettings(ctx));
    }),
);

export const PUT = withApiErrorHandling(
    requirePermission<Params>('automations.manage', async (req: NextRequest, _route, ctx) => {
        const input = await parseJsonBody(req, AutomationSettingsSchema);
        return jsonResponse(await setAutomationSettings(ctx, input, expectedVersionFrom(req)));
    }),
);
