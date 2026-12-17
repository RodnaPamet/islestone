/**
 * DELETE /api/v1/work-items/{workItemId}/links/{linkId} (sub-phase 5.2b; owner decision 642): remove one of the item's links.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's permissions, visibility and the key's projects apply.
 */
import { removeWorkItemLink } from '@/app-layer/usecases/work-item-collab';
import { resolveApiWorkItemId } from '@/app-layer/usecases/api-v1';
import { withApiKey } from '@/lib/api/v1/context';

export const DELETE = withApiKey<{ workItemId: string; linkId: string }>('work_items:write', async (_req, { params, ctx }) => {
    await removeWorkItemLink(ctx, await resolveApiWorkItemId(ctx, params.workItemId), params.linkId);
    return { id: params.linkId, deleted: true as const };
});
