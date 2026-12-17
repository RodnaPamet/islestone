/**
 * GET /api/v1/work-items/{workItemId}/relations (sub-phase 5.2a; owner decision 642): a work item's relations; an end the key's person may not see is sent as its id alone.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { listWorkItemRelations } from '@/app-layer/usecases/work-item-relations';
import { resolveApiWorkItemId } from '@/app-layer/usecases/api-v1';
import { withApiKey } from '@/lib/api/v1/context';
import { serializeRelations } from '@/lib/api/v1/serialize';

export const GET = withApiKey<{ workItemId: string }>('work_items:read', async (_req, { params, ctx }) => ({
    items: serializeRelations(await listWorkItemRelations(ctx, await resolveApiWorkItemId(ctx, params.workItemId))),
}));
