/**
 * GET /api/v1/projects/{projectId} (sub-phase 5.2a; owner decision 642): one project.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { getProject } from '@/app-layer/usecases/project';
import { withApiKey } from '@/lib/api/v1/context';
import { serializeProject } from '@/lib/api/v1/serialize';

export const GET = withApiKey<{ projectId: string }>('workspace:read', async (_req, { params, ctx }) => serializeProject(await getProject(ctx, params.projectId)));
