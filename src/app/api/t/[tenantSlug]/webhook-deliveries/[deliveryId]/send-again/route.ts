/**
 * "Send again" for one delivery (sub-phase 5.2c): a new delivery with the
 * same id and payload, a fresh timestamp and signature, audited.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { sendDeliveryAgain } from '@/app-layer/usecases/webhook';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; deliveryId: string }>('integrations.manage', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await sendDeliveryAgain(ctx, params.deliveryId), { status: 202 });
    }),
);
