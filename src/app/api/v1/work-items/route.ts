/**
 * GET /api/v1/work-items (sub-phase 5.2a; owner decision 642): work items, with the list's filters and orders in their public names, one keyset page at a time.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { listWorkItems } from '@/app-layer/usecases/work-item';
import { withApiKey } from '@/lib/api/v1/context';
import { parseQuery } from '@/lib/api/v1/query';
import { WorkItemListQuery } from '@/lib/api/v1/schemas';
import { serializePageInfo, serializeWorkItemSummary, toListQuery } from '@/lib/api/v1/serialize';
import { normalizeQ } from '@/lib/filters/query-helpers';
import { customFieldConditionsOf } from '@/lib/schemas/work-item';

export const GET = withApiKey('work_items:read', async (req, { ctx }) => {
    const q = toListQuery(parseQuery(req, WorkItemListQuery));
    const page = await listWorkItems(ctx, { ...q, q: normalizeQ(q.q), customFields: customFieldConditionsOf(req.nextUrl.searchParams) });
    return { items: page.items.map(serializeWorkItemSummary), pageInfo: serializePageInfo(page.pageInfo) };
});
