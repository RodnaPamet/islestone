/**
 * A chat connection's linked accounts (sub-phase 5.4a; decision 705):
 * keyset-paged (`?cursor=`), each named by the member's name in Islestone,
 * never the provider's profile. `integrations.manage`. Closed by
 * `CHAT_SLACK`, a 404.
 */
import type { NextRequest } from 'next/server';

import { listChatConnectionIdentities } from '@/app-layer/usecases/chat-connection';
import { jsonResponse } from '@/lib/api-response';
import { whenSlackOpen } from '@/lib/chat/http';
import { withApiErrorHandling } from '@/lib/errors/api';
import { chatIdParam } from '@/lib/schemas/chat';
import { requirePermission } from '@/lib/security/permission-middleware';

type Params = { tenantSlug: string; connectionId: string };

export const GET = withApiErrorHandling(
    whenSlackOpen(
        requirePermission<Params>('integrations.manage', async (req: NextRequest, { params }, ctx) => {
            return jsonResponse(await listChatConnectionIdentities(ctx, chatIdParam(params.connectionId), req.nextUrl.searchParams.get('cursor')));
        }),
    ),
);
