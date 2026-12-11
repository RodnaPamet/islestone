/**
 * The Automations page's Analytics tab (sub-phase 5.1b; `automations.view`):
 * executions per day by status, the rates, the busiest and slowest rules and
 * the commonest refusal codes over the last 7, 30 or 90 days.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { getAutomationAnalytics } from '@/app-layer/usecases/automation-analytics';
import { AutomationAnalyticsQuerySchema } from '@/app-layer/schemas/automation.schemas';

type Params = { tenantSlug: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('automations.view', async (req: NextRequest, _route, ctx) => {
        const q = AutomationAnalyticsQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        return jsonResponse(await getAutomationAnalytics(ctx, q.days));
    }),
);
