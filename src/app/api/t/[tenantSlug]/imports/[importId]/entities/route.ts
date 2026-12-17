/**
 * An import's staged rows by outcome, or the dry run's planned refusals
 * (`PLANNED_REFUSED`), 100 a page by ordinal (sub-phase 5.5a).
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { listImportEntities } from '@/app-layer/usecases/import/work-import';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { whenImportsOpen } from '@/lib/import/http';
import { ImportEntitiesQuerySchema } from '@/lib/schemas/imports';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    whenImportsOpen(
        requirePermission<{ tenantSlug: string; importId: string }>('admin.manage', async (req: NextRequest, { params }, ctx) => {
            const q = ImportEntitiesQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
            return jsonResponse(await listImportEntities(ctx, params.importId, q));
        }),
    ),
);
