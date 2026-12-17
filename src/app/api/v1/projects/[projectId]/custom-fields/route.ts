/**
 * GET /api/v1/projects/{projectId}/custom-fields (sub-phase 5.2a; owner decision 642): a project's custom fields with their options.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { listCustomFields } from '@/app-layer/usecases/custom-field';
import { withApiKey } from '@/lib/api/v1/context';
import { parseQuery } from '@/lib/api/v1/query';
import { ArchivedQuery } from '@/lib/api/v1/schemas';
import { serializeCustomField } from '@/lib/api/v1/serialize';

export const GET = withApiKey<{ projectId: string }>('workspace:read', async (req, { params, ctx }) => {
    const q = parseQuery(req, ArchivedQuery);
    const rows = await listCustomFields(ctx, params.projectId, { includeArchived: q.archived === 'true' });
    return { items: rows.map(serializeCustomField) };
});
