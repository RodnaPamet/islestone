/**
 * "Unlink" (sub-phase 5.4a; decision 705), through the undo toast: the
 * caller's own linked chat account under `work_items.view`, or another
 * member's when the caller holds `integrations.manage` (asked in the usecase,
 * audited `AUTHZ_DENIED` otherwise). Closed by `CHAT_SLACK`, a 404.
 */
import type { NextRequest } from 'next/server';

import { unlinkChatIdentity } from '@/app-layer/usecases/chat-identity';
import { jsonResponse } from '@/lib/api-response';
import { whenSlackOpen } from '@/lib/chat/http';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

type Params = { tenantSlug: string; identityId: string };

export const DELETE = withApiErrorHandling(
    whenSlackOpen(
        requirePermission<Params>('work_items.view', async (_req: NextRequest, { params }, ctx) => {
            return jsonResponse(await unlinkChatIdentity(ctx, params.identityId));
        }),
    ),
);
