/**
 * One webhook (sub-phase 5.2c): read with its whole URL, changed on the
 * version it was read at (`If-Match` required, 428 without), deleted (soft;
 * its waiting deliveries cancelled, its log kept until the purge).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { requirePermission } from '@/lib/security/permission-middleware';
import { deleteWebhook, getWebhook, updateWebhook } from '@/app-layer/usecases/webhook';
import { UpdateWebhookSchema } from '@/lib/schemas/webhook';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; webhookId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('integrations.manage', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await getWebhook(ctx, params.webhookId));
    }),
);

export const PATCH = withApiErrorHandling(
    requirePermission<Params>('integrations.manage', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, UpdateWebhookSchema);
        return jsonResponse(await updateWebhook(ctx, params.webhookId, input, expectedVersionFrom(req)));
    }),
);

export const DELETE = withApiErrorHandling(
    requirePermission<Params>('integrations.manage', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await deleteWebhook(ctx, params.webhookId));
    }),
);
