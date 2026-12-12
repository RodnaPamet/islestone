/**
 * GET /api/v1/projects/{projectId}/milestones (sub-phase 5.2a; owner decision 642): a project's milestones with their progress.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { listMilestones } from '@/app-layer/usecases/milestone';
import { withApiKey } from '@/lib/api/v1/context';
import { serializeMilestone } from '@/lib/api/v1/serialize';

export const GET = withApiKey<{ projectId: string }>('workspace:read', async (_req, { params, ctx }) => ({
    items: (await listMilestones(ctx, params.projectId)).map(serializeMilestone),
}));
