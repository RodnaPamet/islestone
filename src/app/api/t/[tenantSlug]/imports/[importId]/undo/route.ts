/**
 * "Undo import" (decision 733): within 30 days of completion, with the
 * project's key typed as the confirmation; the import's created items are
 * soft-deleted as one group, kept where someone changed them. On the
 * import's version (`If-Match`); `admin.manage` and `work_items.delete`, a
 * person only (sub-phase 5.5a).
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { undoImport } from '@/app-layer/usecases/import/work-import';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { whenImportsOpen } from '@/lib/import/http';
import { ImportUndoSchema } from '@/lib/schemas/imports';
import { requirePermission } from '@/lib/security/permission-middleware';
import { parseJsonBody } from '@/lib/validation/route';

export const POST = withApiErrorHandling(
    whenImportsOpen(
        requirePermission<{ tenantSlug: string; importId: string }>('admin.manage', async (req: NextRequest, { params }, ctx) => {
            const input = await parseJsonBody(req, ImportUndoSchema);
            return jsonResponse(await undoImport(ctx, params.importId, input, expectedVersionFrom(req)));
        }),
    ),
);
