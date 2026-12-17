/**
 * "Start a dry run" (decision 731): the import moves to CHECKING and the job plans every row.
 * On the import's version (`If-Match`); `admin.manage`, a person only
 * (sub-phase 5.5a).
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { requestDryRun } from '@/app-layer/usecases/import/work-import';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { whenImportsOpen } from '@/lib/import/http';
import { requirePermission } from '@/lib/security/permission-middleware';

export const POST = withApiErrorHandling(
    whenImportsOpen(
        requirePermission<{ tenantSlug: string; importId: string }>('admin.manage', async (req: NextRequest, { params }, ctx) =>
            jsonResponse(await requestDryRun(ctx, params.importId, expectedVersionFrom(req))),
        ),
    ),
);
