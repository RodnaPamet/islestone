/**
 * "Link" (sub-phase 5.4a; decision 704): `POST { connectionId }` under
 * `work_items.view`, a signed-in person. Answers `{ authorizeUrl }`, Sign in
 * with Slack's page, and sets the sealed state cookie (with the OpenID nonce)
 * the identity callback checks. Closed by `CHAT_SLACK`, a 404.
 */
import type { NextRequest } from 'next/server';

import { startSlackLink } from '@/app-layer/usecases/chat-identity';
import { jsonResponse } from '@/lib/api-response';
import { chatStateCookieOptions, whenSlackOpen } from '@/lib/chat/http';
import { withApiErrorHandling } from '@/lib/errors/api';
import { LinkChatAccountSchema } from '@/lib/schemas/chat';
import { requirePermission } from '@/lib/security/permission-middleware';
import { parseJsonBody } from '@/lib/validation/route';

export const POST = withApiErrorHandling(
    whenSlackOpen(
        requirePermission<{ tenantSlug: string }>('work_items.view', async (req: NextRequest, _route, ctx) => {
            const { connectionId } = await parseJsonBody(req, LinkChatAccountSchema);
            const { authorizeUrl, stateCookie } = await startSlackLink(ctx, connectionId);
            const res = jsonResponse({ authorizeUrl });
            res.cookies.set(stateCookie.name, stateCookie.value, chatStateCookieOptions());
            return res;
        }),
    ),
);
