/**
 * "Run again" (sub-phase 5.1a; owner decision 623): the rule run on an
 * earlier execution's event, as a new execution naming the person
 * (`automations.manage`; audited `AUTOMATION_RULE_RETRIGGERED`). There is no
 * automatic retry.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { retriggerAutomationRule } from '@/app-layer/usecases/automation-execution';
import { RetriggerAutomationRuleSchema } from '@/app-layer/schemas/automation.schemas';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; ruleId: string };

export const POST = withApiErrorHandling(
    requirePermission<Params>('automations.manage', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, RetriggerAutomationRuleSchema);
        return jsonResponse(await retriggerAutomationRule(ctx, params.ruleId, input.executionId), { status: 202 });
    }),
);
