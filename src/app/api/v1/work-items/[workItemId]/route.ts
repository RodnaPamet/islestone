/**
 * GET /api/v1/work-items/{workItemId} (sub-phase 5.2a; owner decision 642): one work item, by its id or its key (`ISL-12`), with its description as a document and as plain text; `ETag` its version.
 * PATCH (sub-phase 5.2b): its title, description, priority, type and dates, or its status alone, with `If-Match` as the internal rules ask (428 for a title or description without it, 409 on a stale version).
 * DELETE (sub-phase 5.2b): the item and its sub-items, restored together.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { deleteWorkItem, getWorkItem } from '@/app-layer/usecases/work-item';
import { resolveApiWorkItemId, updateApiWorkItem } from '@/app-layer/usecases/api-v1';
import { withApiKey } from '@/lib/api/v1/context';
import { UpdateWorkItemRequest } from '@/lib/api/v1/schemas';
import { serializeWorkItem, toUpdateInput } from '@/lib/api/v1/serialize';
import { expectedVersionFrom } from '@/lib/http/if-match';

export const GET = withApiKey<{ workItemId: string }>('work_items:read', async (_req, { params, ctx }) => {
    const item = await getWorkItem(ctx, await resolveApiWorkItemId(ctx, params.workItemId));
    return serializeWorkItem(item);
});

export const PATCH = withApiKey<{ workItemId: string }>('work_items:write', async (req, { params, ctx, body }) => {
    const change = toUpdateInput(UpdateWorkItemRequest.parse(body));
    const expected = expectedVersionFrom(req);
    return serializeWorkItem(await updateApiWorkItem(ctx, await resolveApiWorkItemId(ctx, params.workItemId), change, expected));
});

export const DELETE = withApiKey<{ workItemId: string }>('work_items:delete', async (_req, { params, ctx }) => {
    const id = await resolveApiWorkItemId(ctx, params.workItemId);
    const result = await deleteWorkItem(ctx, id);
    return { id, deleted: true as const, deletedCount: result.count };
});
