/**
 * The caller's own linked chat accounts (sub-phase 5.4a; decision 704): each
 * Slack workspace this workspace connected and the caller's link to it, for
 * `/t/<slug>/account/chat`. `work_items.view`, keyed off the caller. Closed by
 * `CHAT_SLACK`, a 404.
 */
import type { NextRequest } from 'next/server';

import { getMyChatAccounts } from '@/app-layer/usecases/chat-identity';
import { jsonResponse } from '@/lib/api-response';
import { whenSlackOpen } from '@/lib/chat/http';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    whenSlackOpen(
        requirePermission<{ tenantSlug: string }>('work_items.view', async (_req: NextRequest, _route, ctx) => {
            return jsonResponse(await getMyChatAccounts(ctx));
        }),
    ),
);
