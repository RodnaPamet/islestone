/**
 * "Start a dry run" (decision 731): the import moves to CHECKING and the job plans every row.
 * On the import's version (`If-Match`); `admin.manage`, a person only
 * (sub-phase 5.5a). `{ fresh: true }` is "Start a new dry run": a Jira import
 * reads its source again (5.5b).
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { requestDryRun } from '@/app-layer/usecases/import/work-import';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { whenImportsOpen } from '@/lib/import/http';
import { readCappedBody } from '@/lib/intake/public/capped-body';
import { ImportDryRunSchema } from '@/lib/schemas/imports';
import { badRequest } from '@/lib/errors/types';
import { requirePermission } from '@/lib/security/permission-middleware';

export const POST = withApiErrorHandling(
    whenImportsOpen(
        requirePermission<{ tenantSlug: string; importId: string }>('admin.manage', async (req: NextRequest, { params }, ctx) => {
            // An empty body is a dry run from the staged copy; `{ fresh: true }` reads a Jira source again (5.5b).
            const text = await readCappedBody(req, 1_024);
            let raw: unknown = {};
            if (text.trim()) {
                try {
                    raw = JSON.parse(text);
                } catch {
                    throw badRequest('The body is not JSON.');
                }
            }
            const parsed = ImportDryRunSchema.safeParse(raw);
            if (!parsed.success) throw badRequest('The body is not valid.');
            return jsonResponse(await requestDryRun(ctx, params.importId, expectedVersionFrom(req), parsed.data));
        }),
    ),
);
