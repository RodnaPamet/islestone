/**
 * "Connect Slack" (sub-phase 5.4a; ADR 0022; owner decisions 700, 701 and
 * 703): `POST` under `integrations.manage`, a signed-in person. Answers
 * `{ authorizeUrl }`, which the browser navigates to, and sets the sealed
 * state cookie the install callback checks. Refused 409
 * `CHAT_CONNECTION_LIMIT` past five. Closed by `CHAT_SLACK`, a 404.
 */
import type { NextRequest } from 'next/server';

import { startSlackConnect } from '@/app-layer/usecases/chat-connection';
import { jsonResponse } from '@/lib/api-response';
import { chatStateCookieOptions, whenSlackOpen } from '@/lib/chat/http';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const POST = withApiErrorHandling(
    whenSlackOpen(
        requirePermission<{ tenantSlug: string }>('integrations.manage', async (_req: NextRequest, _route, ctx) => {
            const { authorizeUrl, stateCookie } = await startSlackConnect(ctx);
            const res = jsonResponse({ authorizeUrl });
            res.cookies.set(stateCookie.name, stateCookie.value, chatStateCookieOptions());
            return res;
        }),
    ),
);
