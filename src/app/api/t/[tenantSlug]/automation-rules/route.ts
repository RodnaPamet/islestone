/**
 * Automation rules (sub-phase 5.1a; owner decision 616). GET lists the
 * workspace's rules (`automations.view`); POST creates one
 * (`automations.manage`; the usecase also asks that the saver holds the
 * action's keys and is a person).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { createAutomationRule, listAutomationRules } from '@/app-layer/usecases/automation-rule';
import { AutomationRuleListQuerySchema, CreateAutomationRuleSchema } from '@/app-layer/schemas/automation.schemas';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('automations.view', async (req: NextRequest, _route, ctx) => {
        const q = AutomationRuleListQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        const items = await listAutomationRules(ctx, {
            status: q.status,
            projectId: q.projectId,
            triggerEvent: q.triggerEvent,
            held: q.held === undefined ? undefined : q.held === 'true',
        });
        return jsonResponse({ items });
    }),
);

export const POST = withApiErrorHandling(
    requirePermission<Params>('automations.manage', async (req: NextRequest, _route, ctx) => {
        const input = await parseJsonBody(req, CreateAutomationRuleSchema);
        return jsonResponse(await createAutomationRule(ctx, input), { status: 201 });
    }),
);
