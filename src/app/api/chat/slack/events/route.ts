/**
 * Slack's Events API (sub-phase 5.4a; ADR 0022; the map's "Receiving"; rules
 * 11, 13 to 15 and 18): a machine caller under `/api/chat`, gated by
 * `acceptSlackRequest` (the switch, a per-IP bound, the capped body, the
 * signature). `url_verification` answers its challenge; every other event is
 * acknowledged at once and queued (`receiveSlackEvent`), deduplicated on its
 * `event_id`. The same 200 whatever it found; nothing is fetched here.
 */
import type { NextRequest } from 'next/server';

import { receiveSlackEvent } from '@/app-layer/usecases/chat-slack';
import { jsonResponse } from '@/lib/api-response';
import { acceptSlackRequest } from '@/lib/chat/http';
import { parseSlackEventDelivery } from '@/lib/chat/slack/payloads';
import { withApiErrorHandling } from '@/lib/errors/api';
import { badRequest } from '@/lib/errors/types';
import { recordChatReceived } from '@/lib/observability/metrics';

export const POST = withApiErrorHandling(async (req: NextRequest) => {
    const accepted = await acceptSlackRequest(req, 'event');
    if (!accepted.ok) return accepted.response;
    let body: unknown;
    try {
        body = JSON.parse(accepted.rawBody);
    } catch {
        throw badRequest('The event body must be JSON.');
    }
    const delivery = parseSlackEventDelivery(body);
    if (delivery.kind === 'url_verification') return jsonResponse({ challenge: delivery.challenge });
    if (delivery.kind === 'ignored') {
        recordChatReceived({ kind: 'event', outcome: 'ignored' });
        return jsonResponse({ ok: true });
    }
    await receiveSlackEvent(delivery);
    return jsonResponse({ ok: true });
},
    // Slack's senders share few addresses: the mutation tier's 60 a minute
    // would refuse a busy workspace. `acceptSlackRequest` meters each address
    // at CHAT_SLACK_RECEIVER_LIMIT before it reads the body.
    { rateLimit: false },
);
