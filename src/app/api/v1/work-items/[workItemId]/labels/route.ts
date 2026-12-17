/**
 * PUT /api/v1/work-items/{workItemId}/labels (sub-phase 5.2b; owner decision 642): replace the item's labels with the ones named (an empty list removes them all).
 * A single-field change: `If-Match` optional, its version checked when named.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's permissions, visibility and the key's projects apply.
 */
import { setWorkItemLabels } from '@/app-layer/usecases/work-item-collab';
import { resolveApiWorkItemId } from '@/app-layer/usecases/api-v1';
import { withApiKey } from '@/lib/api/v1/context';
import { SetLabelsRequest } from '@/lib/api/v1/schemas';
import { serializeWorkItem } from '@/lib/api/v1/serialize';
import { expectedVersionFrom } from '@/lib/http/if-match';

export const PUT = withApiKey<{ workItemId: string }>('work_items:write', async (req, { params, ctx, body }) => {
    const input = SetLabelsRequest.parse(body);
    const id = await resolveApiWorkItemId(ctx, params.workItemId);
    return serializeWorkItem(await setWorkItemLabels(ctx, id, input.labelIds, expectedVersionFrom(req)));
});
