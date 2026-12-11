/**
 * One execution (sub-phase 5.1a). GET reads it (`automations.view`); PATCH
 * `{ status: 'CANCELLED' }` cancels one not yet finished
 * (`automations.manage`; audited). No other change is offered (the map's
 * rule 11).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { cancelAutomationExecution, getAutomationExecution } from '@/app-layer/usecases/automation-execution';
import { CancelAutomationExecutionSchema } from '@/app-layer/schemas/automation.schemas';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; executionId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('automations.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await getAutomationExecution(ctx, params.executionId));
    }),
);

export const PATCH = withApiErrorHandling(
    requirePermission<Params>('automations.manage', async (req: NextRequest, { params }, ctx) => {
        await parseJsonBody(req, CancelAutomationExecutionSchema);
        return jsonResponse(await cancelAutomationExecution(ctx, params.executionId));
    }),
);
