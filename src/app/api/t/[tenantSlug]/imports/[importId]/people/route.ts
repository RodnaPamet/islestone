/**
 * An import's people (sub-phase 5.5a, decision 728): GET the source's people
 * with the suggestions an exact address gave; PUT the person's decisions
 * (a member or Nobody each), on the import's version.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { listImportPeople, setImportPeople } from '@/app-layer/usecases/import/work-import';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { whenImportsOpen } from '@/lib/import/http';
import { ImportPeopleSchema } from '@/lib/schemas/imports';
import { requirePermission } from '@/lib/security/permission-middleware';
import { parseJsonBody } from '@/lib/validation/route';

export const GET = withApiErrorHandling(
    whenImportsOpen(
        requirePermission<{ tenantSlug: string; importId: string }>('admin.manage', async (_req: NextRequest, { params }, ctx) =>
            jsonResponse({ people: await listImportPeople(ctx, params.importId) }),
        ),
    ),
);

export const PUT = withApiErrorHandling(
    whenImportsOpen(
        requirePermission<{ tenantSlug: string; importId: string }>('admin.manage', async (req: NextRequest, { params }, ctx) => {
            const input = await parseJsonBody(req, ImportPeopleSchema);
            return jsonResponse(await setImportPeople(ctx, params.importId, input.people, expectedVersionFrom(req)));
        }),
    ),
);
