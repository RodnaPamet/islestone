/**
 * "Replace secret" (sub-phase 5.2c): a new signing secret, answered once;
 * the one it replaces keeps signing beside it for 24 hours.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { replaceWebhookSecret } from '@/app-layer/usecases/webhook';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; webhookId: string }>('integrations.manage', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await replaceWebhookSecret(ctx, params.webhookId), { headers: { 'Cache-Control': 'no-store' } });
    }),
);
