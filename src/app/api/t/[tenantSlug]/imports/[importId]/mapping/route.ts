/**
 * An import's mapping (sub-phase 5.5a, the map's flow 2): the whole mapping
 * on the import's version (`If-Match`); a new dry run is asked after it.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { setImportMapping } from '@/app-layer/usecases/import/work-import';
import { jsonResponse } from '@/lib/api-response';
import { badRequest } from '@/lib/errors/types';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { whenImportsOpen } from '@/lib/import/http';
import { requirePermission } from '@/lib/security/permission-middleware';

export const PUT = withApiErrorHandling(
    whenImportsOpen(
        requirePermission<{ tenantSlug: string; importId: string }>('admin.manage', async (req: NextRequest, { params }, ctx) => {
            let body: unknown;
            try {
                body = await req.json();
            } catch {
                throw badRequest('The body is not JSON.');
            }
            return jsonResponse(await setImportMapping(ctx, params.importId, body, expectedVersionFrom(req)));
        }),
    ),
);
