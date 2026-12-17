/**
 * Slack's HTTP edges (sub-phase 5.4a; docs/porting/maps/5.4.md, "Receiving";
 * rules 1, 13 and 18): the deployment switch as a 404 in front of every Slack
 * route, the receivers' one gate, and the sealed state cookie's attributes.
 * Server-only. Written fresh for Islestone.
 *
 * The four receivers (`/api/chat/slack/events`, `…/interactions`,
 * `…/commands`, `…/options`) sit under one `MACHINE_CALLER_PREFIXES` entry,
 * `/api/chat`, public at the edge, so `acceptSlackRequest` is all that stands
 * in front of them (`tests/guards/machine-caller-paths-self-authenticate.test.ts`
 * holds every receiver's POST to it):
 *
 * 1. Slack closed on the deployment (`CHAT_SLACK`, or no app configured): 404,
 *    nothing read;
 * 2. a per-IP containment bucket (`chat-ip`, 1,200 a minute; Slack sends from
 *    shared addresses);
 * 3. the body through the capped stream (256 KB, 413 past it; bytes that are
 *    not UTF-8 are a 400), never parsed before it is verified;
 * 4. Slack's signature over the raw bytes and the signed timestamp within
 *    300 seconds (`verifySlackSignature`): 401 `SIGNATURE_REFUSED` otherwise.
 */
import { NextResponse, type NextRequest } from 'next/server';

import { env } from '@/env';
import { AppError } from '@/lib/errors/types';
import { readCappedBody } from '@/lib/intake/public/capped-body';
import { recordChatReceived } from '@/lib/observability/metrics';
import { logger } from '@/lib/observability/logger';
import { CHAT_SLACK_RECEIVER_LIMIT } from '@/lib/security/rate-limit';
import { enforceRateLimit, isRateLimitBypassed } from '@/lib/security/rate-limit-middleware';

import { CHAT_STATE_COOKIE_PATH, CHAT_STATE_MAX_AGE_MS } from './oauth-state';
import { verifySlackSignature } from './slack/signature';
import { isSlackAvailable } from './switch';

/** Slack's payloads are small; a larger body is refused before it is read whole. */
export const SLACK_RECEIVER_MAX_BYTES = 256 * 1024;

export type SlackReceiverKind = 'event' | 'interaction' | 'command' | 'options';

const notFound = () => NextResponse.json({ error: { code: 'NOT_FOUND', message: 'Not Found' } }, { status: 404 });

/** Closed (`CHAT_SLACK`, or the deployment has no Slack app), every Slack route answers 404 before its permission check. */
export function whenSlackOpen<A extends unknown[]>(handler: (req: NextRequest, ...rest: A) => Promise<Response>) {
    return async (req: NextRequest, ...rest: A): Promise<Response> => {
        if (!isSlackAvailable()) return notFound();
        return handler(req, ...rest);
    };
}

/**
 * The receivers' gate: the switch, the per-IP bound, the capped body and the
 * signature, in that order. Answers the verified raw body, or a response the
 * route returns as it is.
 */
export async function acceptSlackRequest(req: NextRequest, kind: SlackReceiverKind): Promise<{ ok: true; rawBody: string } | { ok: false; response: Response }> {
    if (!isSlackAvailable()) return { ok: false, response: notFound() };
    if (!isRateLimitBypassed()) {
        const blocked = enforceRateLimit(req, { scope: 'chat-ip', config: CHAT_SLACK_RECEIVER_LIMIT }).response;
        if (blocked) return { ok: false, response: blocked };
    }
    const rawBody = await readCappedBody(req, SLACK_RECEIVER_MAX_BYTES);
    const check = verifySlackSignature({
        secret: env.SLACK_SIGNING_SECRET,
        timestamp: req.headers.get('x-slack-request-timestamp'),
        signature: req.headers.get('x-slack-signature'),
        rawBody,
    });
    if (!check.ok) {
        recordChatReceived({ kind, outcome: 'refused' });
        logger.warn('slack request refused', { component: 'chat', kind, reason: check.reason });
        throw new AppError('The request signature is not valid.', 'SIGNATURE_REFUSED', 401);
    }
    return { ok: true, rawBody };
}

/** HttpOnly, `SameSite=Lax` (it survives Slack's redirect back), scoped to the callbacks, ten minutes. */
export function chatStateCookieOptions() {
    return {
        httpOnly: true,
        sameSite: 'lax' as const,
        secure: env.NODE_ENV === 'production',
        path: CHAT_STATE_COOKIE_PATH,
        maxAge: Math.floor(CHAT_STATE_MAX_AGE_MS / 1000),
    };
}
