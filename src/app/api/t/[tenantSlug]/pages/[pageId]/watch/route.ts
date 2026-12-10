/**
 * Watching a page (sub-phase 4.1c, decision 364): whether the caller watches
 * it and how many do (GET), watch it (PUT), stop watching (DELETE). Anyone
 * who may read the page. Key: `pages.view`.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { getPageWatch, unwatchPage, watchPage } from '@/app-layer/usecases/page-links';

type Params = { tenantSlug: string; pageId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('pages.view', async (_req: NextRequest, { params }, ctx) => jsonResponse(await getPageWatch(ctx, params.pageId))),
);

export const PUT = withApiErrorHandling(
    requirePermission<Params>('pages.view', async (_req: NextRequest, { params }, ctx) => jsonResponse(await watchPage(ctx, params.pageId))),
);

export const DELETE = withApiErrorHandling(
    requirePermission<Params>('pages.view', async (_req: NextRequest, { params }, ctx) => jsonResponse(await unwatchPage(ctx, params.pageId))),
);
