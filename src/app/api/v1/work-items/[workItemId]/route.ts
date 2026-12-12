/**
 * GET /api/v1/work-items/{workItemId} (sub-phase 5.2a; owner decision 642): one work item, by its id or its key (`ISL-12`), with its description as a document and as plain text.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { getWorkItem } from '@/app-layer/usecases/work-item';
import { resolveApiWorkItemId } from '@/app-layer/usecases/api-v1';
import { withApiKey } from '@/lib/api/v1/context';
import { serializeWorkItem } from '@/lib/api/v1/serialize';

export const GET = withApiKey<{ workItemId: string }>('work_items:read', async (_req, { params, ctx }) => {
    const item = await getWorkItem(ctx, await resolveApiWorkItemId(ctx, params.workItemId));
    return serializeWorkItem(item);
});
