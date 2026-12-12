/**
 * Revoke an API key (sub-phase 5.2a; owner decision 646): one's own under
 * `api_keys.create`, another person's under `api_keys.manage`, asked by the
 * usecase and audited `AUTHZ_DENIED` when refused. Revoked, never deleted.
 *
 * Rewritten from inflect-compliance's `src/app/api/t/[tenantSlug]/admin/api-keys/[keyId]/route.ts` (PROVENANCE.md).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { revokeApiKey } from '@/app-layer/usecases/api-keys';

export const DELETE = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; keyId: string }>('api_keys.create', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await revokeApiKey(ctx, params.keyId));
    }),
);
