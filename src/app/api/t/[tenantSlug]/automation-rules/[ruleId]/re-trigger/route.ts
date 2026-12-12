/**
 * "Run again" (sub-phase 5.1a; owner decision 623): the rule run on an
 * earlier execution's event, as a new execution naming the person
 * (`automations.manage`; audited `AUTOMATION_RULE_RETRIGGERED`). There is no
 * automatic retry. Since 5.1b the body may name a work item instead ("Run
 * now"): the rule run once on that item, its conditions applied.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { retriggerAutomationRule, runAutomationRuleNow } from '@/app-layer/usecases/automation-execution';
import { RetriggerAutomationRuleSchema } from '@/app-layer/schemas/automation.schemas';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; ruleId: string };

export const POST = withApiErrorHandling(
    requirePermission<Params>('automations.manage', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, RetriggerAutomationRuleSchema);
        const queued = 'workItemId' in input ? await runAutomationRuleNow(ctx, params.ruleId, input.workItemId) : await retriggerAutomationRule(ctx, params.ruleId, input.executionId);
        return jsonResponse(queued, { status: 202 });
    }),
);
