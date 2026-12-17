/**
 * "Resume": from the cursor, as the person resuming (audited).
 * On the import's version (`If-Match`); `admin.manage`, a person only
 * (sub-phase 5.5a).
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { resumeImport } from '@/app-layer/usecases/import/work-import';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { whenImportsOpen } from '@/lib/import/http';
import { requirePermission } from '@/lib/security/permission-middleware';

export const POST = withApiErrorHandling(
    whenImportsOpen(
        requirePermission<{ tenantSlug: string; importId: string }>('admin.manage', async (req: NextRequest, { params }, ctx) =>
            jsonResponse(await resumeImport(ctx, params.importId, expectedVersionFrom(req))),
        ),
    ),
);
