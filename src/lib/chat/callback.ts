/**
 * What both Slack callbacks share (sub-phase 5.4a): where the browser is sent
 * back, with an outcome code from a closed list, and the sealed state cookie
 * cleared (single use). Server-only. Calendar sync's construction
 * (`src/lib/calendar-sync/callback.ts`), written fresh for chat.
 */
import { NextResponse, type NextRequest } from 'next/server';

import { appLink } from '@/app-layer/notifications/app-link';

import { CHAT_STATE_COOKIE_PATH } from './oauth-state';

export const CHAT_CALLBACK_OUTCOMES = [
    'connected',
    'linked',
    'declined',
    'failed',
    'refused',
    'in_use',
    'org_install',
    'limit',
    'disconnecting',
    'wrong_app',
    'already_linked',
    'not_connected',
] as const;
export type ChatCallbackOutcome = (typeof CHAT_CALLBACK_OUTCOMES)[number];

/** A provider's `error` code, only when it has the shape of one; never a description. */
export function chatProviderErrorCode(raw: string | null): string | null {
    return raw && /^[a-z_]{1,64}$/.test(raw) ? raw : raw ? 'unrecognised' : null;
}

export function redirectToChatPage(req: NextRequest, cookieName: string, path: string, outcome: ChatCallbackOutcome): NextResponse {
    const base = /^https?:\/\//.test(appLink('/')) ? appLink('/') : req.nextUrl.origin;
    const url = new URL(path, base);
    url.searchParams.set('slack', outcome);
    const res = NextResponse.redirect(url);
    res.cookies.set(cookieName, '', { path: CHAT_STATE_COOKIE_PATH, maxAge: 0 });
    return res;
}
