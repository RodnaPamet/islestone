/**
 * GET /api/v1/workspace (sub-phase 5.2a; owner decision 642): the workspace, and the calling key's own scopes, expiry and projects. Every live key reads it.
 * The key's scope is named literally; the usecase is the one a person's route
 * calls, so the key's person's visibility and its projects apply.
 */
import { getApiWorkspace } from '@/app-layer/usecases/api-v1';
import { withApiKey } from '@/lib/api/v1/context';

export const GET = withApiKey('any', async (_req, { key, ctx }) => getApiWorkspace(ctx, key));
