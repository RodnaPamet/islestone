/**
 * Webhooks (sub-phase 5.2c; docs/webhooks.md): the workspace's webhooks, and
 * a new one. Under `integrations.manage`, the key Settings → Integrations
 * already asks; a new webhook is a person's act (the usecase refuses an API
 * key, an agent, a job and the system user), and its signing secret is
 * answered once, here, never again.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { createWebhook, listWebhooks } from '@/app-layer/usecases/webhook';
import { CreateWebhookSchema } from '@/lib/schemas/webhook';
import { parseJsonBody } from '@/lib/validation/route';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('integrations.manage', async (_req: NextRequest, _args, ctx) => {
        return jsonResponse(await listWebhooks(ctx));
    }),
);

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('integrations.manage', async (req: NextRequest, _args, ctx) => {
        const input = await parseJsonBody(req, CreateWebhookSchema);
        return jsonResponse(await createWebhook(ctx, input), { status: 201, headers: { 'Cache-Control': 'no-store' } });
    }),
);
