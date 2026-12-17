/**
 * Where Sign in with Slack returns after a member links their own Slack
 * account (sub-phase 5.4a; ADR 0022; decision 704; the map's "Linking a chat
 * account"; rules 6, 9, 10 and 20). Outside `/t/` because Slack redirects to
 * one fixed URI; a signed-in path, not public and not a machine caller.
 *
 * Nothing is stored unless the sealed state verifies, its nonce is the
 * returned `state` and has never been used, and its user is the session's.
 * Then `requirePermission('work_items.view')` for the state's workspace, and
 * the usecase: the code exchanged, the ID token verified (its nonce the
 * sealed one), its Slack team a connection of this workspace. Closed by
 * `CHAT_SLACK`, a 404.
 */
import { NextResponse, type NextRequest } from 'next/server';

import { completeSlackLink } from '@/app-layer/usecases/chat-identity';
import { chatProviderErrorCode, redirectToChatPage } from '@/lib/chat/callback';
import { CHAT_LINK_STATE_COOKIE, chatStateMatches, claimChatStateNonce, unsealChatState } from '@/lib/chat/oauth-state';
import { isSlackAvailable } from '@/lib/chat/switch';
import { withApiErrorHandling } from '@/lib/errors/api';
import { isAppError } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { requirePermission } from '@/lib/security/permission-middleware';

export const GET = withApiErrorHandling(async (req: NextRequest) => {
    if (!isSlackAvailable()) return NextResponse.json({ error: { code: 'NOT_FOUND', message: 'Not Found' } }, { status: 404 });
    const sealed = unsealChatState(req.cookies.get(CHAT_LINK_STATE_COOKIE)?.value, 'link');
    const page = sealed ? `/t/${sealed.tenantSlug}/account/chat` : '/';
    if (!sealed || !sealed.oidcNonce || !chatStateMatches(req.nextUrl.searchParams.get('state'), sealed)) {
        logger.warn('slack identity callback refused: state missing or mismatched', { component: 'chat', hasCookie: req.cookies.has(CHAT_LINK_STATE_COOKIE) });
        return redirectToChatPage(req, CHAT_LINK_STATE_COOKIE, page, 'failed');
    }
    const oidcNonce = sealed.oidcNonce;

    const handler = requirePermission<{ tenantSlug: string }>('work_items.view', async (request, _route, ctx) => {
        if (ctx.userId !== sealed.userId) {
            logger.warn('slack identity callback refused: the state belongs to another person', { component: 'chat', tenantId: ctx.tenantId });
            return redirectToChatPage(request, CHAT_LINK_STATE_COOKIE, page, 'failed');
        }
        if (!(await claimChatStateNonce(sealed.nonce))) {
            logger.warn('slack identity callback refused: the state was used before or cannot be proved unused', { component: 'chat', tenantId: ctx.tenantId });
            return redirectToChatPage(request, CHAT_LINK_STATE_COOKIE, page, 'failed');
        }
        const errorCode = chatProviderErrorCode(request.nextUrl.searchParams.get('error'));
        if (errorCode) {
            logger.info('slack sign-in declined at slack', { component: 'chat', tenantId: ctx.tenantId, errorCode });
            return redirectToChatPage(request, CHAT_LINK_STATE_COOKIE, page, 'declined');
        }
        const code = request.nextUrl.searchParams.get('code');
        if (!code || code.length > 4096) return redirectToChatPage(request, CHAT_LINK_STATE_COOKIE, page, 'failed');
        try {
            const outcome = await completeSlackLink(ctx, { code, oidcNonce });
            return redirectToChatPage(request, CHAT_LINK_STATE_COOKIE, page, outcome);
        } catch (err) {
            logger.warn('slack identity link failed after slack returned', { component: 'chat', tenantId: ctx.tenantId, status: (err as { status?: unknown })?.status ?? null });
            return redirectToChatPage(request, CHAT_LINK_STATE_COOKIE, page, 'failed');
        }
    });
    try {
        return await handler(req, { params: Promise.resolve({ tenantSlug: sealed.tenantSlug }) });
    } catch (err) {
        if (isAppError(err) && (err.status === 401 || err.status === 403 || err.status === 404)) return redirectToChatPage(req, CHAT_LINK_STATE_COOKIE, '/', 'failed');
        throw err;
    }
});
