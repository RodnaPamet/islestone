/**
 * A work item's imported changes (sub-phase 5.5a; owner decision 730): the
 * source's history of the item, shown in its Activity as "In Jira: …",
 * read-only, oldest first, 100 a page, with the item's visibility; and the
 * source key the item came with (its header's "From CSV: ABC-12").
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { importedSourceOfItem, listImportedChanges } from '@/app-layer/usecases/import/work-import';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { ImportedChangesQuerySchema } from '@/lib/schemas/imports';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; workItemId: string }>('work_items.view', async (req: NextRequest, { params }, ctx) => {
        const q = ImportedChangesQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        const [page, source] = await Promise.all([listImportedChanges(ctx, params.workItemId, q), importedSourceOfItem(ctx, params.workItemId)]);
        return jsonResponse({ ...page, source });
    }),
);
