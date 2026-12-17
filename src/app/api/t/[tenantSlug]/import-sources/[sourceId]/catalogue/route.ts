/**
 * A connected source's catalogue (sub-phase 5.5b; the map's flow 1): the
 * Jira projects its account can browse, read through the provider, at most
 * 500. `admin.manage`, a person only; a 404 while imports or Jira's switch
 * are closed.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { readImportSourceCatalogue } from '@/app-layer/usecases/import/import-source';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { whenImportSourcesOpen } from '@/lib/import/http';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    whenImportSourcesOpen(
        requirePermission<{ tenantSlug: string; sourceId: string }>('admin.manage', async (_req: NextRequest, { params }, ctx) => jsonResponse(await readImportSourceCatalogue(ctx, params.sourceId))),
    ),
);
