/**
 * A page's versions (sub-phase 4.1e; docs/pages.md, "Versions"; owner
 * decisions 348 and 349): the list, newest first, without content
 * (`pages.view`), and "Save version" with an optional name (`pages.edit`),
 * recorded by the collaboration server's store path.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { listPageVersions, savePageVersion } from '@/app-layer/usecases/page-version';
import { SavePageVersionSchema } from '@/lib/schemas/page';
import { parseJsonBody } from '@/lib/validation/route';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string }>('pages.view', async (_req: NextRequest, { params }, ctx) =>
        jsonResponse(await listPageVersions(ctx, params.pageId)),
    ),
);

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string }>('pages.edit', async (req: NextRequest, { params }, ctx) => {
        const input = await parseJsonBody(req, SavePageVersionSchema);
        return jsonResponse(await savePageVersion(ctx, params.pageId, { name: input.name ?? null }), { status: 201 });
    }),
);
