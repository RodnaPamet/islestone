/**
 * GET /api/v1/work-item-types (sub-phase 5.2a; owner decision 642): the workspace's work item types.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { withApiKey } from '@/lib/api/v1/context';
import { parseQuery } from '@/lib/api/v1/query';
import { ArchivedQuery } from '@/lib/api/v1/schemas';
import { serializeWorkItemType } from '@/lib/api/v1/serialize';

export const GET = withApiKey('workspace:read', async (req, { ctx }) => {
    const q = parseQuery(req, ArchivedQuery);
    return { items: (await listWorkItemTypes(ctx, { includeArchived: q.archived === 'true' })).map(serializeWorkItemType) };
});
