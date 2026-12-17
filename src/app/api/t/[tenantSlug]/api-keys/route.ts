/**
 * API keys (sub-phase 5.2a; docs/porting/maps/5.2.md, "Routes"; owner
 * decisions 645 to 651): one's own keys, or with `?all=true` every key of the
 * workspace (the usecase asks `api_keys.manage` and audits a refusal); make
 * one (a person only; the secret answered once).
 *
 * Not under `/admin`: a member makes their own keys. The route's key is
 * `api_keys.create`; `api_keys.manage` never stands without it (every built-in
 * role that holds it holds both, and a custom role's save refuses `manage`
 * without `create`), so a manager is never refused here.
 *
 * The create is held to `API_KEY_CREATE_LIMIT` (5 an hour, scope
 * `api-key-create`): a key is a standing credential, and making many in a
 * burst is either a script gone wrong or someone harvesting credentials.
 *
 * Rewritten from inflect-compliance's `src/app/api/t/[tenantSlug]/admin/api-keys/route.ts` (PROVENANCE.md).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { API_KEY_CREATE_LIMIT } from '@/lib/security/rate-limit-middleware';
import { createApiKey, listApiKeys } from '@/app-layer/usecases/api-keys';
import { CreateApiKeySchema } from '@/lib/schemas/api-key';
import { parseJsonBody } from '@/lib/validation/route';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('api_keys.create', async (req: NextRequest, _args, ctx) => {
        const all = new URL(req.url).searchParams.get('all') === 'true';
        return jsonResponse(await listApiKeys(ctx, { all }));
    }),
);

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('api_keys.create', async (req: NextRequest, _args, ctx) => {
        const input = await parseJsonBody(req, CreateApiKeySchema);
        return jsonResponse(await createApiKey(ctx, input), { status: 201, headers: { 'Cache-Control': 'no-store' } });
    }),
    { rateLimit: { config: API_KEY_CREATE_LIMIT, scope: 'api-key-create' } },
);
