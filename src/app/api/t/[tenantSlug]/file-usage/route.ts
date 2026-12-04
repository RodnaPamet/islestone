/**
 * The workspace's file usage (sub-phase 4.4a; owner decision 453): GET
 * (`admin.view`) answers the stored and reserved bytes, the total in force,
 * and whether this deployment has a store and a scanner.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { getFileUsage } from '@/app-layer/usecases/file-settings';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('admin.view', async (_req: NextRequest, _args, ctx) => jsonResponse(await getFileUsage(ctx))),
);
