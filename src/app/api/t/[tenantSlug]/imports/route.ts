/**
 * The workspace's imports (sub-phase 5.5a; docs/imports.md): `admin.manage`,
 * a person only; a 404 while imports are closed (`IMPORTS`). `POST` makes a
 * Jira import of one project of a connected source (5.5b; a 404 while
 * `IMPORT_JIRA` is closed): the project's catalogue read once and stored
 * encrypted in its scope.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { createJiraImport } from '@/app-layer/usecases/import/import-source';
import { listWorkImports } from '@/app-layer/usecases/import/work-import';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { badRequest } from '@/lib/errors/types';
import { whenImportsOpen, whenImportSourcesOpen } from '@/lib/import/http';
import { readCappedJson } from '@/lib/intake/public/capped-body';
import { CreateJiraImportSchema } from '@/lib/schemas/imports';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    whenImportsOpen(requirePermission<{ tenantSlug: string }>('admin.manage', async (_req: NextRequest, _args, ctx) => jsonResponse({ imports: await listWorkImports(ctx) }))),
);

export const POST = withApiErrorHandling(
    whenImportSourcesOpen(
        requirePermission<{ tenantSlug: string }>('admin.manage', async (req: NextRequest, _args, ctx) => {
            const parsed = CreateJiraImportSchema.safeParse(await readCappedJson(req, 8_192));
            if (!parsed.success) throw badRequest('Choose a connected source and one of its projects.', { reason: 'IMPORT_INVALID' });
            return jsonResponse(await createJiraImport(ctx, parsed.data), { status: 201 });
        }),
    ),
);
