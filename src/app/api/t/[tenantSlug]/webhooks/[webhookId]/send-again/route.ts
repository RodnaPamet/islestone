/**
 * "Send again" for every failed delivery of one webhook in a window
 * (sub-phase 5.2c): at most 1,000 (422 `TOO_MANY_DELIVERIES` above, never
 * cut), each with its own id and payload, audited once with the count.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { sendFailedDeliveriesAgain } from '@/app-layer/usecases/webhook';
import { SendAgainFailedSchema } from '@/lib/schemas/webhook';
import { parseJsonBody } from '@/lib/validation/route';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; webhookId: string }>('integrations.manage', async (req: NextRequest, { params }, ctx) => {
        const window = await parseJsonBody(req, SendAgainFailedSchema);
        return jsonResponse(await sendFailedDeliveriesAgain(ctx, params.webhookId, window), { status: 202 });
    }),
);
