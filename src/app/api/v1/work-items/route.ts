/**
 * GET /api/v1/work-items (sub-phase 5.2a; owner decision 642): work items, with the list's filters and orders in their public names, one keyset page at a time.
 * POST /api/v1/work-items (sub-phase 5.2b): create one, through the create a person's route makes (its field set, its bells, its automation events); `Idempotency-Key` honoured.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { createWorkItem, getWorkItem, listWorkItems } from '@/app-layer/usecases/work-item';
import { created, withApiKey } from '@/lib/api/v1/context';
import { parseQuery } from '@/lib/api/v1/query';
import { CreateWorkItemRequest, WorkItemListQuery } from '@/lib/api/v1/schemas';
import { serializePageInfo, serializeWorkItem, serializeWorkItemSummary, toCreateInput, toListQuery } from '@/lib/api/v1/serialize';
import { normalizeQ } from '@/lib/filters/query-helpers';
import { customFieldConditionsOf } from '@/lib/schemas/work-item';

export const GET = withApiKey('work_items:read', async (req, { ctx }) => {
    const q = toListQuery(parseQuery(req, WorkItemListQuery));
    const page = await listWorkItems(ctx, { ...q, q: normalizeQ(q.q), customFields: customFieldConditionsOf(req.nextUrl.searchParams) });
    return { items: page.items.map(serializeWorkItemSummary), pageInfo: serializePageInfo(page.pageInfo) };
});

export const POST = withApiKey('work_items:write', async (_req, { ctx, body }) => {
    const item = await createWorkItem(ctx, toCreateInput(CreateWorkItemRequest.parse(body)));
    return created(serializeWorkItem(await getWorkItem(ctx, item.id)));
});
