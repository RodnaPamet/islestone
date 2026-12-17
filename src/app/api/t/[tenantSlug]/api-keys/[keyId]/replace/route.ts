/**
 * "Replace key" (sub-phase 5.2a; owner decision 649): one's own live key. A
 * new secret, answered once, with the old key's name, scopes and projects and
 * the expiry chosen now; the old key expires 24 hours later. Held to
 * `API_KEY_CREATE_LIMIT` like a create (it makes a credential).
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { API_KEY_CREATE_LIMIT } from '@/lib/security/rate-limit-middleware';
import { replaceApiKey } from '@/app-layer/usecases/api-keys';
import { ReplaceApiKeySchema } from '@/lib/schemas/api-key';
import { parseJsonBody } from '@/lib/validation/route';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; keyId: string }>('api_keys.create', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, ReplaceApiKeySchema);
        return jsonResponse(await replaceApiKey(ctx, params.keyId, input), { status: 201, headers: { 'Cache-Control': 'no-store' } });
    }),
    { rateLimit: { config: API_KEY_CREATE_LIMIT, scope: 'api-key-create' } },
);
