/**
 * PATCH /api/v1/work-items/{workItemId}/comments/{commentId} (sub-phase 5.2b; owner decision 642): change the key's person's own comment (a document or a plain string); another person's is a 403, the item's marked answer 409 `ANSWER_LOCKED`.
 * DELETE (sub-phase 5.2b): delete the key's person's own comment. A key never moderates another person's comment: it never holds an admin's flags.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's permissions, visibility and the key's projects apply.
 */
import { deleteComment, editComment } from '@/app-layer/usecases/work-item-collab';
import { getApiComment, resolveApiWorkItemId } from '@/app-layer/usecases/api-v1';
import { withApiKey } from '@/lib/api/v1/context';
import { CommentRequest } from '@/lib/api/v1/schemas';
import { serializeComment } from '@/lib/api/v1/serialize';

export const PATCH = withApiKey<{ workItemId: string; commentId: string }>('comments:write', async (_req, { params, ctx, body }) => {
    const input = CommentRequest.parse(body);
    const id = await resolveApiWorkItemId(ctx, params.workItemId);
    await editComment(ctx, id, params.commentId, { body: input.body });
    return serializeComment(await getApiComment(ctx, id, params.commentId), id);
});

export const DELETE = withApiKey<{ workItemId: string; commentId: string }>('comments:write', async (_req, { params, ctx }) => {
    await deleteComment(ctx, await resolveApiWorkItemId(ctx, params.workItemId), params.commentId);
    return { id: params.commentId, deleted: true as const };
});
