/**
 * Islestone's own Slack adapter (sub-phase 5.4a; ADR 0022; decision 698: the
 * Vercel Chat SDK is not adopted). The Web API methods 5.4a and 5.4b call, each a
 * small typed function over `slackRequest` (one fixed origin, `safeFetch`),
 * and the two authorize URLs a browser is sent to. Slack's words
 * (`team`, `bot`, `unfurl`, `trigger_id`) stay inside this module and its
 * callers' Slack modules (ADR 0006 rule 5).
 *
 * Nothing of an answer is returned but what the caller uses: a token, ids,
 * a workspace's name, a permalink, whether a channel is shared outside, a
 * person's display name. Method shapes read in Slack's Web API reference and
 * in the Chat SDK's Slack adapter (`vercel/chat` at
 * 3d7ac6f85c8fc8f1b79c0a54f246652e8d25f63b, MIT: `packages/adapter-slack/src/
 * api/client.ts`, `unfurl` and the install in `src/index.ts`) and in
 * `slackapi/node-slack-sdk` at c6a7613141ae006d05d03e41f6e7616c45fad8a9 (MIT:
 * `packages/web-api/src/types/request/chat.ts` L331–382 for `chat.unfurl`), as
 * the map records them; pattern only, no code copied.
 *
 * Server-only. Written fresh for Islestone.
 */
import { env } from '@/env';
import { IntegrationAuthError } from '@/app-layer/integrations/http-errors';
import { verifyIdToken } from '@/lib/chat/id-token';

import { SLACK_ORIGIN, slackRequest, type SlackAnswer } from './provider-http';

/** The bot scopes the install asks for (deploy/slack/app-manifest.yml; decisions 701, 706, 712). */
export const SLACK_BOT_SCOPES = ['commands', 'chat:write', 'links:read', 'links:write', 'users:read', 'channels:read', 'groups:read'] as const;
/** Sign in with Slack's scopes (decision 704): nothing of the profile is kept. */
export const SLACK_OPENID_SCOPES = ['openid', 'profile'] as const;
/** Sign in with Slack's issuer and key set (OpenID Connect; fixed, not discovered). */
export const SLACK_OPENID_ISSUER = 'https://slack.com';
export const SLACK_OPENID_KEYS = 'https://slack.com/openid/connect/keys';

const TEAM_ID = /^T[A-Z0-9]{2,30}$/;
const USER_ID = /^[UW][A-Z0-9]{2,30}$/;
const SCOPE = /^[a-z:._-]{1,64}$/;

/** A Slack answer that is not `ok`, with its code only. */
export class SlackRefusedError extends Error {
    constructor(
        readonly method: string,
        readonly code: string,
    ) {
        super(`Slack refused ${method} (${code}).`);
        this.name = 'SlackRefusedError';
    }
}

function okOrThrow(method: string, answer: SlackAnswer): Record<string, unknown> {
    if (!answer.ok) throw new SlackRefusedError(method, answer.error);
    return answer.json;
}

function clientPair(): { clientId: string; clientSecret: string } {
    if (!env.SLACK_CLIENT_ID || !env.SLACK_CLIENT_SECRET) throw new Error('The deployment has no Slack app configured.');
    return { clientId: env.SLACK_CLIENT_ID, clientSecret: env.SLACK_CLIENT_SECRET };
}

const str = (value: unknown, max = 512): string | null => (typeof value === 'string' && value.length > 0 && value.length <= max ? value : null);

// ─── The install (decisions 700 and 701) ─────────────────────────────

export function slackInstallUrl(input: { state: string; redirectUri: string }): string {
    const url = new URL('/oauth/v2/authorize', SLACK_ORIGIN);
    url.searchParams.set('client_id', clientPair().clientId);
    url.searchParams.set('scope', SLACK_BOT_SCOPES.join(','));
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('state', input.state);
    return url.toString();
}

export interface SlackInstall {
    teamId: string;
    teamName: string;
    botToken: string;
    scopes: string[];
    appId: string | null;
    /** An Enterprise Grid org-wide install: refused in 5.4 (decision 701). */
    organisationWide: boolean;
}

/** `oauth.v2.access`: the install's code for the workspace's bot token. */
export async function exchangeSlackInstallCode(input: { code: string; redirectUri: string }): Promise<SlackInstall> {
    const json = okOrThrow(
        'oauth.v2.access',
        await slackRequest('oauth.v2.access', { auth: clientPair(), form: { code: input.code, redirect_uri: input.redirectUri } }),
    );
    const team = json.team as { id?: unknown; name?: unknown } | null | undefined;
    const token = str(json.access_token, 512);
    const teamId = str(team?.id, 40);
    if (json.token_type !== 'bot' || !token || !token.startsWith('xoxb-') || !teamId || !TEAM_ID.test(teamId)) {
        throw new SlackRefusedError('oauth.v2.access', 'unexpected_install');
    }
    const scopes = (typeof json.scope === 'string' ? json.scope.split(',') : []).map((s) => s.trim()).filter((s) => SCOPE.test(s)).slice(0, 50);
    return {
        teamId,
        teamName: str(team?.name, 200) ?? teamId,
        botToken: token,
        scopes,
        appId: str(json.app_id, 40),
        organisationWide: json.is_enterprise_install === true,
    };
}

/** `apps.uninstall`: removes the app from the Slack workspace and revokes its tokens (decision 701; rule 25). */
export async function uninstallSlackApp(token: string): Promise<'uninstalled' | 'already_gone'> {
    const pair = clientPair();
    try {
        const answer = await slackRequest('apps.uninstall', { auth: { token }, form: { client_id: pair.clientId, client_secret: pair.clientSecret } });
        if (answer.ok) return 'uninstalled';
        throw new SlackRefusedError('apps.uninstall', answer.error);
    } catch (err) {
        // A token Slack no longer honours: the app is already gone from that workspace.
        if (err instanceof IntegrationAuthError) return 'already_gone';
        throw err;
    }
}

// ─── Sign in with Slack (decision 704) ───────────────────────────────

export function slackOpenIdUrl(input: { state: string; nonce: string; redirectUri: string; teamId?: string | null }): string {
    const url = new URL('/openid/connect/authorize', SLACK_ORIGIN);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', SLACK_OPENID_SCOPES.join(' '));
    url.searchParams.set('client_id', clientPair().clientId);
    url.searchParams.set('state', input.state);
    url.searchParams.set('nonce', input.nonce);
    url.searchParams.set('redirect_uri', input.redirectUri);
    if (input.teamId && TEAM_ID.test(input.teamId)) url.searchParams.set('team', input.teamId);
    return url.toString();
}

export interface SlackSignedInUser {
    userId: string;
    teamId: string;
}

/**
 * `openid.connect.token`, then the ID token verified (`verifyIdToken`: the
 * signature by Slack's key set, `iss` exactly `https://slack.com`, `aud` the
 * app, the nonce). Only the Slack user and team ids are read; the token,
 * name, address and picture are dropped here.
 */
export async function signInWithSlack(input: { code: string; redirectUri: string; nonce: string }): Promise<SlackSignedInUser> {
    const pair = clientPair();
    const json = okOrThrow(
        'openid.connect.token',
        await slackRequest('openid.connect.token', { auth: pair, form: { code: input.code, redirect_uri: input.redirectUri, grant_type: 'authorization_code' } }),
    );
    const idToken = str(json.id_token, 8192);
    if (!idToken) throw new SlackRefusedError('openid.connect.token', 'no_id_token');
    const payload = await verifyIdToken(idToken, { issuer: SLACK_OPENID_ISSUER, jwksUri: SLACK_OPENID_KEYS, clientId: pair.clientId, nonce: input.nonce });
    const userId = str(payload['https://slack.com/user_id'], 40) ?? str(payload.sub, 40);
    const teamId = str(payload['https://slack.com/team_id'], 40);
    if (!userId || !USER_ID.test(userId) || !teamId || !TEAM_ID.test(teamId)) throw new SlackRefusedError('openid.connect.token', 'claims');
    return { userId, teamId };
}

// ─── The acts ────────────────────────────────────────────────────────

/** `views.open`: the "Create work item" modal on a `trigger_id` (three seconds, once). */
export async function openSlackView(token: string, triggerId: string, view: Record<string, unknown>): Promise<void> {
    okOrThrow('views.open', await slackRequest('views.open', { auth: { token }, json: { trigger_id: triggerId, view } }));
}

/** `chat.getPermalink`: the message's link back, only on a Slack host over https. */
export async function slackPermalink(token: string, channel: string, shareTs: string): Promise<string | null> {
    const answer = await slackRequest('chat.getPermalink', { auth: { token }, form: { channel, message_ts: shareTs } });
    if (!answer.ok) return null;
    const link = str(answer.json.permalink, 1024);
    if (!link) return null;
    try {
        const url = new URL(link);
        return url.protocol === 'https:' && (url.hostname === 'slack.com' || url.hostname.endsWith('.slack.com')) && !url.username && !url.password ? url.toString() : null;
    } catch {
        return null;
    }
}

/**
 * `conversations.info` (`channels:read`, `groups:read`; decision 712):
 * whether a channel reaches another organisation (Slack Connect, shared or
 * pending). A channel Slack does not describe is `unknown`, treated as
 * shared by every caller.
 */
export async function slackChannelSharing(token: string, channel: string): Promise<'internal' | 'shared' | 'unknown'> {
    const answer = await slackRequest('conversations.info', { auth: { token }, form: { channel } });
    if (!answer.ok) return 'unknown';
    const c = answer.json.channel as Record<string, unknown> | undefined;
    if (!c || typeof c !== 'object') return 'unknown';
    if (c.is_ext_shared === true || c.is_pending_ext_shared === true || c.is_org_shared === true) return 'shared';
    if (c.is_ext_shared === false) return 'internal';
    return 'unknown';
}

export type SlackChannelState = 'internal' | 'shared' | 'archived' | 'gone' | 'unknown' | 'refused';

export interface SlackChannelInfo {
    /**
     * `internal`: the organisation's own; `shared`: Slack Connect, shared or
     * pending (decision 712); `archived`; `gone`: Slack does not find it, or
     * the app cannot see it; `unknown`: Slack described it without saying
     * whether it is shared (treated as shared by every caller); `refused`:
     * Slack answered with another error code (`error`), which says nothing
     * about the channel (no caller posts, none stops the channel).
     */
    state: SlackChannelState;
    /** Whether the app is a member of the channel (`is_member`), so `chat.postMessage` reaches it. */
    isMember: boolean;
    /** The channel's name as Slack has it, at most 200 characters, or null. */
    name: string | null;
    /** Slack's error code when `state` is `refused`. */
    error?: string;
}

/**
 * `conversations.info` read whole for a chat channel (5.4b; C14 and C15): its
 * state, whether the app is in it, and its name. A direct message (`is_im`,
 * `is_mpim`) is not a channel and reads `gone`.
 */
export async function slackChannelInfo(token: string, channel: string): Promise<SlackChannelInfo> {
    const answer = await slackRequest('conversations.info', { auth: { token }, form: { channel } });
    if (!answer.ok) return answer.error === 'channel_not_found' ? { state: 'gone', isMember: false, name: null } : { state: 'refused', isMember: false, name: null, error: answer.error };
    const c = answer.json.channel as Record<string, unknown> | undefined;
    if (!c || typeof c !== 'object' || c.is_im === true || c.is_mpim === true) return { state: 'gone', isMember: false, name: null };
    const name = str(c.name, 200);
    const isMember = c.is_member === true;
    if (c.is_archived === true) return { state: 'archived', isMember, name };
    if (c.is_ext_shared === true || c.is_pending_ext_shared === true || c.is_org_shared === true) return { state: 'shared', isMember, name };
    if (c.is_ext_shared === false) return { state: 'internal', isMember, name };
    return { state: 'unknown', isMember, name };
}

/**
 * `chat.postMessage` (`chat:write`; 5.4b, C13): one post of Block Kit to a
 * channel the app is in, links not unfurled. Answers Slack's answer: `ok`, or
 * `{ ok: false, error }` with the code (`not_in_channel`, `channel_not_found`,
 * `is_archived` and the rest); a 429, a 5xx and a refused credential throw
 * (`provider-http.ts` classifies them).
 */
export async function postSlackChannelMessage(token: string, channel: string, body: { text: string; blocks: unknown[] }): Promise<SlackAnswer> {
    return slackRequest('chat.postMessage', {
        auth: { token },
        json: { channel, text: body.text, blocks: body.blocks, unfurl_links: false, unfurl_media: false },
    });
}

/**
 * `users.info` for each id (`users:read`; decision 706): their display
 * names, at most ten, in parallel, within `deadlineMs`. A person not read in
 * time is left out (the text reads "@Slack user").
 */
export async function slackDisplayNames(token: string, userIds: readonly string[], deadlineMs = 1200): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    const ids = userIds.filter((id) => USER_ID.test(id)).slice(0, 10);
    if (ids.length === 0) return names;
    const reads = ids.map(async (id) => {
        try {
            const answer = await slackRequest('users.info', { auth: { token }, form: { user: id } });
            if (!answer.ok) return;
            const user = answer.json.user as { name?: unknown; real_name?: unknown; profile?: { display_name?: unknown; real_name?: unknown } } | undefined;
            const name = str(user?.profile?.display_name, 80) ?? str(user?.profile?.real_name, 80) ?? str(user?.real_name, 80) ?? str(user?.name, 80);
            if (name) names.set(id, name);
        } catch {
            // A refused or slow read leaves the person unnamed.
        }
    });
    await Promise.race([Promise.all(reads), new Promise<void>((resolve) => setTimeout(resolve, deadlineMs).unref())]);
    return names;
}

/**
 * `chat.unfurl` with the bot token (decision 708): the previews of one
 * shared message, keyed by URL, or (`userAuthRequired`) Slack's own prompt
 * to the poster alone to link their account.
 */
export async function sendSlackUnfurl(
    token: string,
    target: { unfurlId: string; source: 'composer' | 'conversations_history' } | { channel: string; ts: string },
    body: { unfurls: Record<string, Record<string, unknown>> } | { userAuthRequired: true; userAuthUrl: string; userAuthMessage: string },
): Promise<SlackAnswer> {
    const where = 'unfurlId' in target ? { unfurl_id: target.unfurlId, source: target.source } : { channel: target.channel, ts: target.ts };
    const what =
        'unfurls' in body
            ? { unfurls: body.unfurls }
            : { unfurls: {}, user_auth_required: true, user_auth_url: body.userAuthUrl, user_auth_message: body.userAuthMessage };
    return slackRequest('chat.unfurl', { auth: { token }, json: { ...where, ...what } });
}
