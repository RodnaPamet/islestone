/**
 * `/islestone` (sub-phase 5.4a; ADR 0022; decision 707; rules 13, 18 and 27):
 * a machine caller under `/api/chat`, gated by `acceptSlackRequest`. Answered
 * inline with an ephemeral sentence, or nothing when `new` opened the form.
 */
import type { NextRequest } from 'next/server';

import { answerSlashCommand } from '@/app-layer/usecases/chat-slack';
import { acceptSlackRequest } from '@/lib/chat/http';
import { parseSlashCommand } from '@/lib/chat/slack/payloads';
import { withApiErrorHandling } from '@/lib/errors/api';
import { recordChatReceived } from '@/lib/observability/metrics';

export const POST = withApiErrorHandling(async (req: NextRequest) => {
    const accepted = await acceptSlackRequest(req, 'command');
    if (!accepted.ok) return accepted.response;
    const command = parseSlashCommand(accepted.rawBody);
    if (!command) {
        recordChatReceived({ kind: 'command', outcome: 'ignored' });
        return new Response(null, { status: 200 });
    }
    recordChatReceived({ kind: 'command', outcome: 'accepted' });
    const answer = await answerSlashCommand(command);
    return answer ? Response.json(answer) : new Response(null, { status: 200 });
},
    // Slack's senders share few addresses: the mutation tier's 60 a minute
    // would refuse a busy workspace. `acceptSlackRequest` meters each address
    // at CHAT_SLACK_RECEIVER_LIMIT before it reads the body.
    { rateLimit: false },
);
