/**
 * PUT /api/v1/work-items/{workItemId}/custom-fields/{fieldId} (sub-phase 5.2b; owner decision 642): set one custom field's value on the item, or clear it (`null`), parsed against the field's type.
 * A single-field change: `If-Match` optional, its version checked when named.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's permissions, visibility and the key's projects apply.
 */
import { setWorkItemCustomFieldValue } from '@/app-layer/usecases/custom-field';
import { resolveApiWorkItemId } from '@/app-layer/usecases/api-v1';
import { withApiKey } from '@/lib/api/v1/context';
import { SetCustomFieldValueRequest } from '@/lib/api/v1/schemas';
import { serializeWorkItem } from '@/lib/api/v1/serialize';
import { expectedVersionFrom } from '@/lib/http/if-match';

export const PUT = withApiKey<{ workItemId: string; fieldId: string }>('work_items:write', async (req, { params, ctx, body }) => {
    const input = SetCustomFieldValueRequest.parse(body);
    const id = await resolveApiWorkItemId(ctx, params.workItemId);
    return serializeWorkItem(await setWorkItemCustomFieldValue(ctx, id, params.fieldId, input.value, expectedVersionFrom(req)));
});
