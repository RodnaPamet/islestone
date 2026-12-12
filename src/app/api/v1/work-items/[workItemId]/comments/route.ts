/**
 * GET /api/v1/work-items/{workItemId}/comments (sub-phase 5.2a; owner decision 642): a work item's comments, oldest first, one keyset page at a time.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { listComments } from '@/app-layer/usecases/work-item-collab';
import { resolveApiWorkItemId } from '@/app-layer/usecases/api-v1';
import { withApiKey } from '@/lib/api/v1/context';
import { parseQuery } from '@/lib/api/v1/query';
import { PageQuery } from '@/lib/api/v1/schemas';
import { serializeComment, serializePageInfo } from '@/lib/api/v1/serialize';

export const GET = withApiKey<{ workItemId: string }>('work_items:read', async (req, { params, ctx }) => {
    const id = await resolveApiWorkItemId(ctx, params.workItemId);
    const page = await listComments(ctx, id, parseQuery(req, PageQuery));
    return { items: page.items.map((c) => serializeComment(c, id)), pageInfo: serializePageInfo(page.pageInfo) };
});
