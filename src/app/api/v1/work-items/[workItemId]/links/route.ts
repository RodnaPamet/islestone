/**
 * GET /api/v1/work-items/{workItemId}/links (sub-phase 5.2a; owner decision 642): a work item's links; a page link's title only where the key may read pages (never, in v1).
 * POST (sub-phase 5.2b): link a URL, pull request or commit (http or https); `Idempotency-Key` honoured. A page link is not v1's: pages are not in v1.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { addWorkItemLink, listWorkItemLinks } from '@/app-layer/usecases/work-item-collab';
import { resolveApiWorkItemId } from '@/app-layer/usecases/api-v1';
import { created, withApiKey } from '@/lib/api/v1/context';
import { CreateLinkRequest } from '@/lib/api/v1/schemas';
import { serializeLink } from '@/lib/api/v1/serialize';

export const GET = withApiKey<{ workItemId: string }>('work_items:read', async (_req, { params, ctx }) => ({
    items: (await listWorkItemLinks(ctx, await resolveApiWorkItemId(ctx, params.workItemId))).map(serializeLink),
}));

export const POST = withApiKey<{ workItemId: string }>('work_items:write', async (_req, { params, ctx, body }) => {
    const input = CreateLinkRequest.parse(body);
    const link = await addWorkItemLink(ctx, await resolveApiWorkItemId(ctx, params.workItemId), { type: input.type, location: input.location, title: input.title ?? null });
    return created(serializeLink(link));
});
