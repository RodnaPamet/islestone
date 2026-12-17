/**
 * A webhook's delivery log (sub-phase 5.2c): newest first, by status and
 * event, keyset-paged. Kept 30 days. Never a response body.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { listWebhookDeliveries } from '@/app-layer/usecases/webhook';
import { DeliveryLogQuerySchema } from '@/lib/schemas/webhook';
import { badRequest } from '@/lib/errors/types';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; webhookId: string }>('integrations.manage', async (req: NextRequest, { params }, ctx) => {
        const parsed = DeliveryLogQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
        if (!parsed.success) throw badRequest('The query is not valid.', { issues: parsed.error.issues.map((i) => i.path.join('.')) });
        return jsonResponse(await listWebhookDeliveries(ctx, params.webhookId, parsed.data));
    }),
);
