/**
 * One chat channel (sub-phase 5.4b; C14): "Remove" (through the undo toast in
 * Settings → Chat), which deletes it, audited `CHAT_CHANNEL_REMOVED`; a rule
 * still naming it fails `CHAT_CHANNEL_GONE` until changed.
 * `integrations.manage` and a signed-in person. Closed by `CHAT_SLACK`, a 404.
 */
import type { NextRequest } from 'next/server';

import { removeChatChannel } from '@/app-layer/usecases/chat-channel';
import { jsonResponse } from '@/lib/api-response';
import { whenSlackOpen } from '@/lib/chat/http';
import { withApiErrorHandling } from '@/lib/errors/api';
import { chatIdParam } from '@/lib/schemas/chat';
import { requirePermission } from '@/lib/security/permission-middleware';

type Params = { tenantSlug: string; channelId: string };

export const DELETE = withApiErrorHandling(
    whenSlackOpen(
        requirePermission<Params>('integrations.manage', async (_req: NextRequest, { params }, ctx) => {
            return jsonResponse(await removeChatChannel(ctx, chatIdParam(params.channelId)));
        }),
    ),
);
