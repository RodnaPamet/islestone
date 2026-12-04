/**
 * One version's content, or the page's current content (`current`), as
 * Markdown and sanitised HTML (sub-phase 4.1e; docs/pages.md, "Versions";
 * owner decision 350): the version view and the compare's input.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { getPageVersionContent } from '@/app-layer/usecases/page-version';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string; versionId: string }>('pages.view', async (_req: NextRequest, { params }, ctx) =>
        jsonResponse(await getPageVersionContent(ctx, params.pageId, params.versionId)),
    ),
);
