/**
 * The Slack payloads Islestone reads (sub-phase 5.4a; the map's "Receiving",
 * "Create a work item from a message" and "Item previews"), as strict-enough
 * Zod schemas over exactly the fields used. A payload is parsed only after
 * its signature verified (`acceptSlackRequest`); a shape this file does not
 * know is ignored, never guessed at. Slack's own words (`team`, `event`,
 * `message`, `view`, `trigger_id`) stay inside this module and the adapter
 * (ADR 0006 rule 5).
 *
 * Shapes read in Slack's API reference, in `slackapi/bolt-js` at
 * 4f2a0b8c57b0e1fcc24dd03adb474a9f4cfe993e (MIT: `src/types/view/index.ts`,
 * `src/types/actions/`) and in the Chat SDK's Slack adapter (`vercel/chat` at
 * 3d7ac6f85c8fc8f1b79c0a54f246652e8d25f63b, MIT: `packages/adapter-slack/src/
 * event.ts`), pattern only, no code copied. Pure; server-only by use.
 * Written fresh for Islestone.
 */
import { z } from 'zod';

const TEAM_ID = z.string().regex(/^T[A-Z0-9]{2,30}$/);
const USER_ID = z.string().regex(/^[UW][A-Z0-9]{2,30}$/);
const CHANNEL_ID = z.string().regex(/^[CDG][A-Z0-9]{2,30}$/);
const TS = z.string().regex(/^[0-9]{1,12}\.[0-9]{1,8}$/);
const SHORT = z.string().max(512);

export const SLACK_ID = { team: TEAM_ID, user: USER_ID, channel: CHANNEL_ID } as const;

// ─── The Events API ──────────────────────────────────────────────────

export const UrlVerificationSchema = z.object({ type: z.literal('url_verification'), challenge: z.string().min(1).max(256) });

export const LinkSharedEventSchema = z.object({
    type: z.literal('link_shared'),
    channel: z.string().max(40),
    user: USER_ID,
    unfurl_id: z.string().min(1).max(256).optional(),
    source: z.enum(['composer', 'conversations_history']).optional(),
    message_ts: z.string().max(40).optional(),
    links: z.array(z.object({ domain: SHORT.optional(), url: z.string().max(2048) })).max(20),
});

export const AppUninstalledEventSchema = z.object({ type: z.literal('app_uninstalled') });
export const TokensRevokedEventSchema = z.object({
    type: z.literal('tokens_revoked'),
    tokens: z.object({ oauth: z.array(z.string().max(40)).max(100).optional(), bot: z.array(z.string().max(40)).max(100).optional() }).optional(),
});

export const EventCallbackSchema = z.object({
    type: z.literal('event_callback'),
    team_id: TEAM_ID,
    api_app_id: z.string().max(40).optional(),
    event_id: z.string().regex(/^Ev[A-Z0-9]{2,40}$/),
    event: z.object({ type: z.string().max(64) }).passthrough(),
});

export type LinkSharedEvent = z.infer<typeof LinkSharedEventSchema>;

/** What an Events API delivery asks of Islestone, or `ignored` for anything it does not handle. */
export type SlackEventDelivery =
    | { kind: 'url_verification'; challenge: string }
    | { kind: 'link_shared'; teamId: string; eventId: string; event: LinkSharedEvent }
    | { kind: 'app_uninstalled'; teamId: string; eventId: string }
    | { kind: 'tokens_revoked'; teamId: string; eventId: string; botRevoked: boolean }
    | { kind: 'ignored' };

export function parseSlackEventDelivery(body: unknown): SlackEventDelivery {
    const verification = UrlVerificationSchema.safeParse(body);
    if (verification.success) return { kind: 'url_verification', challenge: verification.data.challenge };
    const envelope = EventCallbackSchema.safeParse(body);
    if (!envelope.success) return { kind: 'ignored' };
    const { team_id: teamId, event_id: eventId, event } = envelope.data;
    switch (event.type) {
        case 'link_shared': {
            const parsed = LinkSharedEventSchema.safeParse(event);
            return parsed.success ? { kind: 'link_shared', teamId, eventId, event: parsed.data } : { kind: 'ignored' };
        }
        case 'app_uninstalled':
            return { kind: 'app_uninstalled', teamId, eventId };
        case 'tokens_revoked': {
            const parsed = TokensRevokedEventSchema.safeParse(event);
            if (!parsed.success) return { kind: 'ignored' };
            return { kind: 'tokens_revoked', teamId, eventId, botRevoked: (parsed.data.tokens?.bot?.length ?? 0) > 0 };
        }
        default:
            return { kind: 'ignored' };
    }
}

// ─── Interactions (form-encoded, one `payload` field of JSON) ───────

const TEAM = z.object({ id: TEAM_ID });
const USER = z.object({ id: USER_ID });

export const MessageShortcutSchema = z.object({
    type: z.literal('message_action'),
    callback_id: z.string().max(255),
    trigger_id: z.string().min(1).max(255),
    response_url: z.string().max(512).optional(),
    team: TEAM,
    user: USER,
    channel: z.object({ id: CHANNEL_ID }),
    is_enterprise_install: z.boolean().optional(),
    message: z.object({
        ts: TS,
        text: z.string().max(40_000).optional(),
        user: USER_ID.optional(),
    }),
});

const StateValueSchema = z.object({
    type: z.string().max(64),
    value: z.string().max(4000).nullable().optional(),
    selected_option: z.object({ value: z.string().max(150) }).nullable().optional(),
});

export const ViewSubmissionSchema = z.object({
    type: z.literal('view_submission'),
    team: TEAM,
    user: USER,
    view: z.object({
        callback_id: z.string().max(255),
        private_metadata: z.string().max(3000).optional(),
        state: z.object({ values: z.record(z.string().max(255), z.record(z.string().max(255), StateValueSchema)) }),
    }),
});

export const OptionsLoadSchema = z.object({
    type: z.literal('block_suggestion'),
    team: TEAM,
    user: USER,
    action_id: z.string().max(255),
    value: z.string().max(200),
});

export type MessageShortcut = z.infer<typeof MessageShortcutSchema>;
export type ViewSubmission = z.infer<typeof ViewSubmissionSchema>;
export type OptionsLoad = z.infer<typeof OptionsLoadSchema>;

export type SlackInteraction =
    | { kind: 'message_shortcut'; payload: MessageShortcut }
    | { kind: 'view_submission'; payload: ViewSubmission }
    | { kind: 'ignored' };

/** The `payload` field of an interaction's form body, parsed. */
export function interactionPayloadOf(rawBody: string): unknown {
    const raw = new URLSearchParams(rawBody).get('payload');
    if (raw === null || raw.length > 200_000) return null;
    try {
        return JSON.parse(raw) as unknown;
    } catch {
        return null;
    }
}

export function parseSlackInteraction(payload: unknown): SlackInteraction {
    const shortcut = MessageShortcutSchema.safeParse(payload);
    if (shortcut.success) return { kind: 'message_shortcut', payload: shortcut.data };
    const submission = ViewSubmissionSchema.safeParse(payload);
    if (submission.success) return { kind: 'view_submission', payload: submission.data };
    return { kind: 'ignored' };
}

export function parseOptionsLoad(payload: unknown): OptionsLoad | null {
    const parsed = OptionsLoadSchema.safeParse(payload);
    return parsed.success ? parsed.data : null;
}

// ─── The slash command (form-encoded fields) ─────────────────────────

export const SlashCommandSchema = z.object({
    team_id: TEAM_ID,
    user_id: USER_ID,
    channel_id: z.string().max(40),
    command: z.string().max(64),
    text: z.string().max(4000).default(''),
    trigger_id: z.string().min(1).max(255),
    response_url: z.string().max(512).optional(),
    is_enterprise_install: z.enum(['true', 'false']).optional(),
});

export type SlashCommand = z.infer<typeof SlashCommandSchema>;

export function parseSlashCommand(rawBody: string): SlashCommand | null {
    const form = new URLSearchParams(rawBody);
    const parsed = SlashCommandSchema.safeParse(Object.fromEntries(form.entries()));
    return parsed.success ? parsed.data : null;
}

/**
 * `/islestone`'s five words (the map's rule 27): `new <title>`, `link`,
 * `channel add`, `channel remove` (5.4b) and `help`; anything else answers
 * help.
 */
export type SlashCommandIntent = { word: 'new'; title: string } | { word: 'link' } | { word: 'channelAdd' } | { word: 'channelRemove' } | { word: 'help' };

export function slashCommandIntent(text: string): SlashCommandIntent {
    const trimmed = text.trim();
    const [first = '', ...rest] = trimmed.split(/\s+/);
    switch (first.toLowerCase()) {
        case 'new':
            return { word: 'new', title: trimmed.slice(first.length).trim() };
        case 'link':
            return rest.length === 0 ? { word: 'link' } : { word: 'help' };
        case 'channel': {
            const [verb = '', ...more] = rest;
            if (more.length > 0) return { word: 'help' };
            if (verb.toLowerCase() === 'add') return { word: 'channelAdd' };
            if (verb.toLowerCase() === 'remove') return { word: 'channelRemove' };
            return { word: 'help' };
        }
        default:
            return { word: 'help' };
    }
}
