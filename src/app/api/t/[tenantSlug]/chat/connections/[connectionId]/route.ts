/**
 * One chat connection (sub-phase 5.4a): read, and "Disconnect" (through the
 * undo toast in Settings → Chat), which moves it to DISCONNECTING and queues
 * the teardown (Slack's `apps.uninstall`, then the token, the links and the
 * row; rule 25). `integrations.manage`, a signed-in person for the DELETE.
 * Closed by `CHAT_SLACK`, a 404.
 */
import type { NextRequest } from 'next/server';

import { disconnectChatConnection, getChatConnection } from '@/app-layer/usecases/chat-connection';
import { jsonResponse } from '@/lib/api-response';
import { whenSlackOpen } from '@/lib/chat/http';
import { withApiErrorHandling } from '@/lib/errors/api';
import { chatIdParam } from '@/lib/schemas/chat';
import { requirePermission } from '@/lib/security/permission-middleware';

type Params = { tenantSlug: string; connectionId: string };

export const GET = withApiErrorHandling(
    whenSlackOpen(
        requirePermission<Params>('integrations.manage', async (_req: NextRequest, { params }, ctx) => {
            return jsonResponse(await getChatConnection(ctx, chatIdParam(params.connectionId)));
        }),
    ),
);

export const DELETE = withApiErrorHandling(
    whenSlackOpen(
        requirePermission<Params>('integrations.manage', async (_req: NextRequest, { params }, ctx) => {
            return jsonResponse(await disconnectChatConnection(ctx, chatIdParam(params.connectionId)));
        }),
    ),
);
