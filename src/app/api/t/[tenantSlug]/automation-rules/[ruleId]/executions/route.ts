/**
 * One rule's execution log, newest first (sub-phase 5.1a; `automations.view`).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { listAutomationExecutions } from '@/app-layer/usecases/automation-execution';
import { AutomationExecutionListQuerySchema } from '@/app-layer/schemas/automation.schemas';

type Params = { tenantSlug: string; ruleId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('automations.view', async (req: NextRequest, { params }, ctx) => {
        const q = AutomationExecutionListQuerySchema.omit({ ruleId: true }).parse(Object.fromEntries(req.nextUrl.searchParams));
        return jsonResponse(await listAutomationExecutions(ctx, { ...q, ruleId: params.ruleId }));
    }),
);
