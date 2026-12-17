/**
 * POST /api/v1/work-items/{workItemId}/restore (sub-phase 5.2b; owner decision 642): restore a deleted work item, by its id, with everything deleted together with it; answers the item as it now reads.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's permissions, visibility and the key's projects apply.
 */
import { getWorkItem, restoreWorkItem } from '@/app-layer/usecases/work-item';
import { withApiKey } from '@/lib/api/v1/context';
import { serializeWorkItem } from '@/lib/api/v1/serialize';

export const POST = withApiKey<{ workItemId: string }>('work_items:delete', async (_req, { params, ctx }) => {
    await restoreWorkItem(ctx, params.workItemId);
    return serializeWorkItem(await getWorkItem(ctx, params.workItemId));
});
