/**
 * Remove a connected import source (sub-phase 5.5b; decision 722): the
 * credential destroyed at once, the row kept for the imports that name it.
 * `admin.manage`, a person only; a 404 while imports or Jira's switch are
 * closed.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { removeImportSource } from '@/app-layer/usecases/import/import-source';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { whenImportSourcesOpen } from '@/lib/import/http';
import { requirePermission } from '@/lib/security/permission-middleware';

export const DELETE = withApiErrorHandling(
    whenImportSourcesOpen(
        requirePermission<{ tenantSlug: string; sourceId: string }>('admin.manage', async (_req: NextRequest, { params }, ctx) => jsonResponse(await removeImportSource(ctx, params.sourceId))),
    ),
);
