/**
 * One delivery (sub-phase 5.2c): its attempts (status, time taken, why it
 * failed; never a response body) and the payload it carries.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { getWebhookDelivery } from '@/app-layer/usecases/webhook';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; deliveryId: string }>('integrations.manage', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await getWebhookDelivery(ctx, params.deliveryId));
    }),
);
