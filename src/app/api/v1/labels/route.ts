/**
 * GET /api/v1/labels (sub-phase 5.2a; owner decision 642): the workspace's and the teams' labels.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { listLabels } from '@/app-layer/usecases/label';
import { withApiKey } from '@/lib/api/v1/context';
import { parseQuery } from '@/lib/api/v1/query';
import { LabelListQuery } from '@/lib/api/v1/schemas';
import { serializeLabel } from '@/lib/api/v1/serialize';

export const GET = withApiKey('workspace:read', async (req, { ctx }) => {
    const q = parseQuery(req, LabelListQuery);
    return { items: (await listLabels(ctx, { teamId: q.teamId })).map(serializeLabel) };
});
