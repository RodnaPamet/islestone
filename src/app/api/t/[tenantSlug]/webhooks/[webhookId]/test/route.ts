/**
 * "Send test" (sub-phase 5.2c): one `webhook.test` delivery, at most five a
 * webhook an hour (429 `TEST_LIMIT`), refused while the webhook is off or on
 * hold.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { sendWebhookTest } from '@/app-layer/usecases/webhook';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; webhookId: string }>('integrations.manage', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await sendWebhookTest(ctx, params.webhookId), { status: 202 });
    }),
);
