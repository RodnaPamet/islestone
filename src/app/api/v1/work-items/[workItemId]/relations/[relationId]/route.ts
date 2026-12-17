/**
 * DELETE /api/v1/work-items/{workItemId}/relations/{relationId} (sub-phase 5.2b; owner decision 642): remove one of the item's relations.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's permissions, visibility and the key's projects apply.
 */
import { removeWorkItemRelation } from '@/app-layer/usecases/work-item-relations';
import { resolveApiWorkItemId } from '@/app-layer/usecases/api-v1';
import { withApiKey } from '@/lib/api/v1/context';

export const DELETE = withApiKey<{ workItemId: string; relationId: string }>('work_items:write', async (_req, { params, ctx }) => {
    await removeWorkItemRelation(ctx, await resolveApiWorkItemId(ctx, params.workItemId), params.relationId);
    return { id: params.relationId, deleted: true as const };
});
