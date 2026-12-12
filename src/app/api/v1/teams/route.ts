/**
 * GET /api/v1/teams (sub-phase 5.2a; owner decision 642): the workspace's teams.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { listTeams } from '@/app-layer/usecases/team';
import { withApiKey } from '@/lib/api/v1/context';
import { serializeTeam } from '@/lib/api/v1/serialize';

export const GET = withApiKey('workspace:read', async (_req, { ctx }) => ({ items: (await listTeams(ctx)).map(serializeTeam) }));
