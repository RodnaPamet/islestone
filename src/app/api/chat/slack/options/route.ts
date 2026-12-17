/**
 * The create form's project choices past the static hundred (sub-phase 5.4a;
 * Slack's external select): a machine caller under `/api/chat`, gated by
 * `acceptSlackRequest`; the linked member's projects whose name or key holds
 * the typed text, answered inline.
 */
import type { NextRequest } from 'next/server';

import { loadProjectOptions } from '@/app-layer/usecases/chat-slack';
import { acceptSlackRequest } from '@/lib/chat/http';
import { interactionPayloadOf, parseOptionsLoad } from '@/lib/chat/slack/payloads';
import { withApiErrorHandling } from '@/lib/errors/api';
import { recordChatReceived } from '@/lib/observability/metrics';

export const POST = withApiErrorHandling(async (req: NextRequest) => {
    const accepted = await acceptSlackRequest(req, 'options');
    if (!accepted.ok) return accepted.response;
    const load = parseOptionsLoad(interactionPayloadOf(accepted.rawBody));
    if (!load) {
        recordChatReceived({ kind: 'options', outcome: 'ignored' });
        return Response.json({ options: [] });
    }
    recordChatReceived({ kind: 'options', outcome: 'accepted' });
    return Response.json(await loadProjectOptions(load));
},
    // Slack's senders share few addresses: the mutation tier's 60 a minute
    // would refuse a busy workspace. `acceptSlackRequest` meters each address
    // at CHAT_SLACK_RECEIVER_LIMIT before it reads the body.
    { rateLimit: false },
);
