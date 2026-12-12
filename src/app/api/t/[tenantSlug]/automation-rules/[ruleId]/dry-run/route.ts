/**
 * "Test" (sub-phase 5.1b; the map's "The builder"): what the rule would do
 * over a chosen item or an earlier execution's event, writing nothing
 * (`automations.view`; the item read as the caller).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { dryRunAutomationRule } from '@/app-layer/usecases/automation-execution';
import { DryRunAutomationRuleSchema } from '@/app-layer/schemas/automation.schemas';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; ruleId: string };

export const POST = withApiErrorHandling(
    requirePermission<Params>('automations.view', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, DryRunAutomationRuleSchema);
        return jsonResponse(await dryRunAutomationRule(ctx, params.ruleId, input));
    }),
);
