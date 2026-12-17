/**
 * GET /api/v1/members (sub-phase 5.2a; owner decision 642): the active members with their role.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { listApiMembers } from '@/app-layer/usecases/api-v1';
import { withApiKey } from '@/lib/api/v1/context';
import { serializeMember } from '@/lib/api/v1/serialize';

export const GET = withApiKey('workspace:read', async (_req, { ctx }) => ({ items: (await listApiMembers(ctx)).map(serializeMember) }));
