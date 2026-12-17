/**
 * The workspace's imports (sub-phase 5.5a; docs/imports.md): `admin.manage`,
 * a person only; a 404 while imports are closed (`IMPORTS`).
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { listWorkImports } from '@/app-layer/usecases/import/work-import';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { whenImportsOpen } from '@/lib/import/http';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    whenImportsOpen(requirePermission<{ tenantSlug: string }>('admin.manage', async (_req: NextRequest, _args, ctx) => jsonResponse({ imports: await listWorkImports(ctx) }))),
);
