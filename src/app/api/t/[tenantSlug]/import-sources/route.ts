/**
 * The workspace's connected import sources (sub-phase 5.5b; docs/imports.md,
 * "Connected sources"; owner decisions 720 to 723): `admin.manage`, a person
 * only. `GET` lists them (a credential's last four characters, never the
 * credential); `POST` connects a Jira Cloud site, the token checked with the
 * site before anything is stored. A 404 while imports or Jira's switch are
 * closed.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { connectJiraSource, listImportSources } from '@/app-layer/usecases/import/import-source';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { badRequest } from '@/lib/errors/types';
import { whenImportSourcesOpen } from '@/lib/import/http';
import { readCappedJson } from '@/lib/intake/public/capped-body';
import { ConnectJiraSourceSchema } from '@/lib/schemas/imports';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    whenImportSourcesOpen(requirePermission<{ tenantSlug: string }>('admin.manage', async (_req: NextRequest, _args, ctx) => jsonResponse({ sources: await listImportSources(ctx) }))),
);

export const POST = withApiErrorHandling(
    whenImportSourcesOpen(
        requirePermission<{ tenantSlug: string }>('admin.manage', async (req: NextRequest, _args, ctx) => {
            const parsed = ConnectJiraSourceSchema.safeParse(await readCappedJson(req, 8_192));
            if (!parsed.success) throw badRequest('Give the site, the email and the API token.', { reason: 'SOURCE_INVALID' });
            return jsonResponse(await connectJiraSource(ctx, parsed.data), { status: 201 });
        }),
    ),
);
