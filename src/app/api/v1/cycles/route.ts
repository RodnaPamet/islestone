/**
 * GET /api/v1/cycles (sub-phase 5.2a; owner decision 642): the teams' cycles.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { listCycles } from '@/app-layer/usecases/cycle';
import { withApiKey } from '@/lib/api/v1/context';
import { parseQuery } from '@/lib/api/v1/query';
import { CycleListQuery } from '@/lib/api/v1/schemas';
import { serializeCycle } from '@/lib/api/v1/serialize';

export const GET = withApiKey('workspace:read', async (req, { ctx }) => {
    const q = parseQuery(req, CycleListQuery);
    return { items: (await listCycles(ctx, { teamId: q.teamId, status: q.status })).map(serializeCycle) };
});
