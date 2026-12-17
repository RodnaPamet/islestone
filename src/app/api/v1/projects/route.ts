/**
 * GET /api/v1/projects (sub-phase 5.2a; owner decision 642): the projects the key may see.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { listProjects } from '@/app-layer/usecases/project';
import { withApiKey } from '@/lib/api/v1/context';
import { parseQuery } from '@/lib/api/v1/query';
import { ProjectListQuery } from '@/lib/api/v1/schemas';
import { serializeProject } from '@/lib/api/v1/serialize';

export const GET = withApiKey('workspace:read', async (req, { ctx }) => {
    const q = parseQuery(req, ProjectListQuery);
    const rows = await listProjects(ctx, { teamId: q.teamId, includeArchived: q.archived === 'true' });
    return { items: rows.map(serializeProject) };
});
