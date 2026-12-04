/**
 * Restore a version (sub-phase 4.1e; docs/pages.md, "Versions"; owner
 * decisions 348 and 361): a forward change through the collaboration server,
 * which records a before-restore version first (`pages.edit`).
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { restorePageVersion } from '@/app-layer/usecases/page-version';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string; versionId: string }>('pages.edit', async (_req: NextRequest, { params }, ctx) =>
        jsonResponse(await restorePageVersion(ctx, params.pageId, params.versionId)),
    ),
);
