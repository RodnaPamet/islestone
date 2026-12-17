/**
 * The workspace's chat channels (sub-phase 5.4b; C14; owner decisions 703
 * and 711): Settings → Chat's list and the rule builder's "Channels" picker,
 * each with its name, who added it, whether a post reaches it and the rules
 * that post to it, under `integrations.manage`. Closed by `CHAT_SLACK`, a 404.
 */
import type { NextRequest } from 'next/server';

import { listChatChannels } from '@/app-layer/usecases/chat-channel';
import { jsonResponse } from '@/lib/api-response';
import { whenSlackOpen } from '@/lib/chat/http';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(
    whenSlackOpen(
        requirePermission<{ tenantSlug: string }>('integrations.manage', async (_req: NextRequest, _route, ctx) => {
            return jsonResponse(await listChatChannels(ctx));
        }),
    ),
);
