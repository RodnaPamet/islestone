/**
 * Where Slack returns after an Owner or Admin installs the app (sub-phase
 * 5.4a; ADR 0022; the map's "Connecting", step 2; rules 9 and 10). Outside
 * `/t/` because Slack redirects to one fixed URI; a signed-in path, not
 * public and not a machine caller.
 *
 * Nothing is stored unless the sealed state cookie verifies, its nonce is the
 * returned `state` and has never been used, and the state's user is the
 * session's. Then `requirePermission('integrations.manage')` for the state's
 * workspace (an audited 403 otherwise), Slack's `error` (its code only), and
 * the usecase. Closed by `CHAT_SLACK`, a 404. Calendar sync's callback's
 * construction, written for Slack.
 */
import { NextResponse, type NextRequest } from 'next/server';

import { completeSlackConnect } from '@/app-layer/usecases/chat-connection';
import { chatProviderErrorCode, redirectToChatPage } from '@/lib/chat/callback';
import { CHAT_CONNECT_STATE_COOKIE, chatStateMatches, claimChatStateNonce, unsealChatState } from '@/lib/chat/oauth-state';
import { isSlackAvailable } from '@/lib/chat/switch';
import { withApiErrorHandling } from '@/lib/errors/api';
import { isAppError } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(async (req: NextRequest) => {
    if (!isSlackAvailable()) return NextResponse.json({ error: { code: 'NOT_FOUND', message: 'Not Found' } }, { status: 404 });
    const sealed = unsealChatState(req.cookies.get(CHAT_CONNECT_STATE_COOKIE)?.value, 'connect');
    const settings = sealed ? `/t/${sealed.tenantSlug}/settings/chat` : '/';
    if (!sealed || !chatStateMatches(req.nextUrl.searchParams.get('state'), sealed)) {
        logger.warn('slack install callback refused: state missing or mismatched', { component: 'chat', hasCookie: req.cookies.has(CHAT_CONNECT_STATE_COOKIE) });
        return redirectToChatPage(req, CHAT_CONNECT_STATE_COOKIE, settings, 'failed');
    }

    const handler = requirePermission<{ tenantSlug: string }>('integrations.manage', async (request, _route, ctx) => {
        if (ctx.userId !== sealed.userId) {
            logger.warn('slack install callback refused: the state belongs to another person', { component: 'chat', tenantId: ctx.tenantId });
            return redirectToChatPage(request, CHAT_CONNECT_STATE_COOKIE, settings, 'failed');
        }
        if (!(await claimChatStateNonce(sealed.nonce))) {
            logger.warn('slack install callback refused: the state was used before or cannot be proved unused', { component: 'chat', tenantId: ctx.tenantId });
            return redirectToChatPage(request, CHAT_CONNECT_STATE_COOKIE, settings, 'failed');
        }
        const errorCode = chatProviderErrorCode(request.nextUrl.searchParams.get('error'));
        if (errorCode) {
            logger.info('slack install declined at slack', { component: 'chat', tenantId: ctx.tenantId, errorCode });
            return redirectToChatPage(request, CHAT_CONNECT_STATE_COOKIE, settings, 'declined');
        }
        const code = request.nextUrl.searchParams.get('code');
        if (!code || code.length > 4096) return redirectToChatPage(request, CHAT_CONNECT_STATE_COOKIE, settings, 'failed');
        try {
            const outcome = await completeSlackConnect(ctx, { code });
            return redirectToChatPage(request, CHAT_CONNECT_STATE_COOKIE, settings, outcome);
        } catch (err) {
            logger.warn('slack install failed after slack returned', { component: 'chat', tenantId: ctx.tenantId, status: (err as { status?: unknown })?.status ?? null });
            return redirectToChatPage(request, CHAT_CONNECT_STATE_COOKIE, settings, 'failed');
        }
    });
    try {
        return await handler(req, { params: Promise.resolve({ tenantSlug: sealed.tenantSlug }) });
    } catch (err) {
        if (isAppError(err) && (err.status === 401 || err.status === 403 || err.status === 404)) return redirectToChatPage(req, CHAT_CONNECT_STATE_COOKIE, '/', 'failed');
        throw err;
    }
});
