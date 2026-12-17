/**
 * GET /api/v1/work-items/{workItemId}/links (sub-phase 5.2a; owner decision 642): a work item's links; a page link's title only where the key may read pages (never, in v1).
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { listWorkItemLinks } from '@/app-layer/usecases/work-item-collab';
import { resolveApiWorkItemId } from '@/app-layer/usecases/api-v1';
import { withApiKey } from '@/lib/api/v1/context';
import { serializeLink } from '@/lib/api/v1/serialize';

export const GET = withApiKey<{ workItemId: string }>('work_items:read', async (_req, { params, ctx }) => ({
    items: (await listWorkItemLinks(ctx, await resolveApiWorkItemId(ctx, params.workItemId))).map(serializeLink),
}));
