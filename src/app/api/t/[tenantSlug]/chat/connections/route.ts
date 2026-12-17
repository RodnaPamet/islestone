/**
 * Settings → Chat's read (sub-phase 5.4a; ADR 0022; owner decision 703):
 * the workspace's chat connections with their state and linked-account
 * counts, under `integrations.manage`. Closed by `CHAT_SLACK`, a 404.
 */
import type { NextRequest } from 'next/server';

import { getChatSettings } from '@/app-layer/usecases/chat-connection';
import { jsonResponse } from '@/lib/api-response';
import { whenSlackOpen } from '@/lib/chat/http';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    whenSlackOpen(
        requirePermission<{ tenantSlug: string }>('integrations.manage', async (_req: NextRequest, _route, ctx) => {
            return jsonResponse(await getChatSettings(ctx));
        }),
    ),
);
