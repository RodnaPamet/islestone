/**
 * One import (sub-phase 5.5a): its file, mapping, dry run, progress and
 * outcome, and what the reader may do (`viewer`). Settings → Import reads it
 * every five seconds while it runs.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { getWorkImport } from '@/app-layer/usecases/import/work-import';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { whenImportsOpen } from '@/lib/import/http';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    whenImportsOpen(
        requirePermission<{ tenantSlug: string; importId: string }>('admin.manage', async (_req: NextRequest, { params }, ctx) =>
            jsonResponse(await getWorkImport(ctx, params.importId)),
        ),
    ),
);
