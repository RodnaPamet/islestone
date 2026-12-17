/**
 * PUT /api/v1/work-items/{workItemId}/cycle (sub-phase 5.2b; owner decision 642): put the item in a cycle of its team that is not completed, or take it out (`null`).
 * A single-field change: `If-Match` optional, its version checked when named.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's permissions, visibility and the key's projects apply.
 */
import { setWorkItemCycle } from '@/app-layer/usecases/cycle';
import { resolveApiWorkItemId } from '@/app-layer/usecases/api-v1';
import { withApiKey } from '@/lib/api/v1/context';
import { SetCycleRequest } from '@/lib/api/v1/schemas';
import { serializeWorkItem } from '@/lib/api/v1/serialize';
import { expectedVersionFrom } from '@/lib/http/if-match';

export const PUT = withApiKey<{ workItemId: string }>('work_items:write', async (req, { params, ctx, body }) => {
    const input = SetCycleRequest.parse(body);
    const id = await resolveApiWorkItemId(ctx, params.workItemId);
    return serializeWorkItem(await setWorkItemCycle(ctx, id, { cycleId: input.cycleId }, expectedVersionFrom(req)));
});
