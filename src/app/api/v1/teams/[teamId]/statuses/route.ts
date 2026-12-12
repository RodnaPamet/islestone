/**
 * GET /api/v1/teams/{teamId}/statuses (sub-phase 5.2a; owner decision 642): a team's statuses (workflow states), in its workflow order.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { listWorkflowStates } from '@/app-layer/usecases/workflow-state';
import { withApiKey } from '@/lib/api/v1/context';
import { parseQuery } from '@/lib/api/v1/query';
import { ArchivedQuery } from '@/lib/api/v1/schemas';
import { serializeStatus } from '@/lib/api/v1/serialize';

export const GET = withApiKey<{ teamId: string }>('workspace:read', async (req, { params, ctx }) => {
    const q = parseQuery(req, ArchivedQuery);
    const rows = await listWorkflowStates(ctx, params.teamId, { includeArchived: q.archived === 'true' });
    return { items: rows.map((s, i) => serializeStatus(s, i)) };
});
