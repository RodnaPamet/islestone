/**
 * Slack's interactivity (sub-phase 5.4a; ADR 0022; decisions 706 and 707; the
 * map's "Create a work item from a message"; rules 13, 14, 18 and 30): a
 * machine caller under `/api/chat`, gated by `acceptSlackRequest`. Answered
 * inline, within Slack's three seconds: "Create work item" on a message's menu
 * opens the form (`openCreateFromShortcut`), its submit creates the item
 * (`submitCreateModal`). Anything else is acknowledged and ignored.
 */
import type { NextRequest } from 'next/server';

import { openCreateFromShortcut, submitCreateModal } from '@/app-layer/usecases/chat-slack';
import { acceptSlackRequest } from '@/lib/chat/http';
import { interactionPayloadOf, parseSlackInteraction } from '@/lib/chat/slack/payloads';
import { withApiErrorHandling } from '@/lib/errors/api';
import { recordChatReceived } from '@/lib/observability/metrics';

export const POST = withApiErrorHandling(async (req: NextRequest) => {
    const accepted = await acceptSlackRequest(req, 'interaction');
    if (!accepted.ok) return accepted.response;
    const interaction = parseSlackInteraction(interactionPayloadOf(accepted.rawBody));
    if (interaction.kind === 'message_shortcut') {
        recordChatReceived({ kind: 'interaction', outcome: 'accepted' });
        await openCreateFromShortcut(interaction.payload);
        return new Response(null, { status: 200 });
    }
    if (interaction.kind === 'view_submission') {
        recordChatReceived({ kind: 'interaction', outcome: 'accepted' });
        const answer = await submitCreateModal(interaction.payload);
        return Object.keys(answer).length === 0 ? new Response(null, { status: 200 }) : Response.json(answer);
    }
    recordChatReceived({ kind: 'interaction', outcome: 'ignored' });
    return new Response(null, { status: 200 });
},
    // Slack's senders share few addresses: the mutation tier's 60 a minute
    // would refuse a busy workspace. `acceptSlackRequest` meters each address
    // at CHAT_SLACK_RECEIVER_LIMIT before it reads the body.
    { rateLimit: false },
);
