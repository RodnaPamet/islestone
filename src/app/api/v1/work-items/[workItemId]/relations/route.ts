/**
 * GET /api/v1/work-items/{workItemId}/relations (sub-phase 5.2a; owner decision 642): a work item's relations; an end the key's person may not see is sent as its id alone.
 * POST (sub-phase 5.2b): relate it to another item (by id or key): blocks, relates to or duplicates; a cycle of blocks is 409 `RELATION_WOULD_CYCLE`. `Idempotency-Key` honoured.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { addWorkItemRelation, listWorkItemRelations } from '@/app-layer/usecases/work-item-relations';
import { resolveApiWorkItemId } from '@/app-layer/usecases/api-v1';
import { created, withApiKey } from '@/lib/api/v1/context';
import { CreateRelationRequest } from '@/lib/api/v1/schemas';
import { serializeRelations } from '@/lib/api/v1/serialize';
import { notFound } from '@/lib/errors/types';

export const GET = withApiKey<{ workItemId: string }>('work_items:read', async (_req, { params, ctx }) => ({
    items: serializeRelations(await listWorkItemRelations(ctx, await resolveApiWorkItemId(ctx, params.workItemId))),
}));

export const POST = withApiKey<{ workItemId: string }>('work_items:write', async (_req, { params, ctx, body }) => {
    const input = CreateRelationRequest.parse(body);
    const id = await resolveApiWorkItemId(ctx, params.workItemId);
    const relation = await addWorkItemRelation(ctx, id, { type: input.type, toId: await resolveApiWorkItemId(ctx, input.workItemId) });
    // The relation as this item's list reads it (its direction, the other end as the key's person sees it).
    const answered = serializeRelations(await listWorkItemRelations(ctx, id)).find((r) => r.id === relation.id);
    if (!answered) throw notFound('Relation not found');
    return created(answered);
});
