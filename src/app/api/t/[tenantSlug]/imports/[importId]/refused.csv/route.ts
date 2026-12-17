/**
 * The refused rows as CSV (sub-phase 5.5a, the map's "Keys and routes"): the
 * line, the code and the row's cells, every text cell guarded against
 * formulas (3.4d's writer), audited `IMPORT_EXPORTED`. A read that decrypts
 * the staged copy, so it is charged to the mutation tier too.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { refusedRowsCsv } from '@/app-layer/usecases/import/work-import';
import { withApiErrorHandling } from '@/lib/errors/api';
import { whenImportsOpen } from '@/lib/import/http';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    whenImportsOpen(
        requirePermission<{ tenantSlug: string; importId: string }>('admin.manage', async (_req: NextRequest, { params }, ctx) => {
            const file = await refusedRowsCsv(ctx, params.importId);
            return new Response(file.body, {
                status: 200,
                headers: {
                    'Content-Type': 'text/csv; charset=utf-8',
                    'Content-Disposition': `attachment; filename="${file.fileName}"`,
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                },
            });
        }),
    ),
    { rateLimit: { everyMethod: true } },
);
