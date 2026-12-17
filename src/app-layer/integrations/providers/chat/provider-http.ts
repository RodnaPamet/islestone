/**
 * The one way Islestone talks to Slack's Web API (sub-phase 5.4a; the map's
 * "Egress" and rule 12; decision 698).
 *
 * Every request goes to one FIXED origin, `https://slack.com`, under
 * `/api/<method>`, through `safeFetch` (private, loopback and metadata
 * addresses refused, the DNS answer pinned, no redirect), with a 10-second
 * timeout and a capped body read (1 MB). The URL is built here from a method
 * name in a closed list and checked against the origin before the request,
 * so nothing a provider or a person sends can point it elsewhere. Slack's
 * one server-supplied URL, a payload's `response_url`, goes through its own
 * pinned module (`response-url.ts`), never this one. No Slack SDK.
 *
 * Failures are classified once, here: Slack's `invalid_auth`,
 * `token_revoked`, `account_inactive`, `not_authed` and `token_expired`, and
 * any 401 or 403, are `IntegrationAuthError` (terminal for the connection); a
 * 429 is `IntegrationRateLimitedError`; a 5xx is `ProviderHttpError`. A
 * Slack `ok: false` with any other code is returned to the caller as
 * `{ ok: false, error }`, the code only (a short identifier, checked), never
 * the body. Nothing of a body reaches an error message or a log line.
 *
 * Tests fake Slack at this seam (`tests/integration/chat-slack.test.ts`
 * replaces `safeFetch`); `tests/guards/chat-egress.test.ts` holds this as the
 * only module of chat that calls the Web API.
 *
 * Server-only. Written fresh for Islestone, on the pattern of
 * `providers/calendar/provider-http.ts` and inflect-compliance's
 * `src/app-layer/integrations/oauth-token-fetch.ts` (pattern only, no code
 * copied: a token endpoint's refusal read for its credential code).
 */
import { safeFetch } from '@/app-layer/automation/webhook-safety';
import { IntegrationAuthError, IntegrationRateLimitedError, ProviderHttpError } from '@/app-layer/integrations/http-errors';
import { readCappedBody } from '@/lib/intake/public/capped-body';

export const SLACK_ORIGIN = 'https://slack.com';
export const SLACK_TIMEOUT_MS = 10_000;
export const SLACK_JSON_MAX_BYTES = 1024 * 1024;

/** The Web API methods 5.4a and 5.4b call (the map's "Egress"), and nothing else. */
export const SLACK_METHODS = [
    'oauth.v2.access',
    'openid.connect.token',
    'views.open',
    'chat.postEphemeral',
    'chat.unfurl',
    'chat.getPermalink',
    'conversations.info',
    'users.info',
    'apps.uninstall',
    // 5.4b: a rule's post to a chat channel (C13).
    'chat.postMessage',
] as const;
export type SlackMethod = (typeof SLACK_METHODS)[number];

/** Slack's codes that mean the credential is gone (not our request). */
export const SLACK_CREDENTIAL_ERRORS: ReadonlySet<string> = new Set(['invalid_auth', 'token_revoked', 'account_inactive', 'not_authed', 'token_expired', 'invalid_client_id', 'bad_client_secret']);

const ERROR_CODE = /^[a-z_]{1,64}$/;

/** Whether `url` is a Web API method's URL on Slack's origin (https, no credentials, no port). */
export function slackUrlAllowed(url: string): boolean {
    let u: URL;
    try {
        u = new URL(url);
    } catch {
        return false;
    }
    if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash) return false;
    if (u.origin !== SLACK_ORIGIN) return false;
    const method = u.pathname.startsWith('/api/') ? u.pathname.slice(5) : '';
    return (SLACK_METHODS as readonly string[]).includes(method);
}

export type SlackAnswer = { ok: true; json: Record<string, unknown> } | { ok: false; error: string };

export interface SlackCall {
    /** A bot token (`Authorization: Bearer`), or the app's client pair (`Authorization: Basic`, the token endpoints). */
    auth: { token: string } | { clientId: string; clientSecret: string };
    /** A JSON body (most methods) or a form body (the token endpoints). */
    json?: Record<string, unknown>;
    form?: Record<string, string>;
}

export async function slackRequest(method: SlackMethod, call: SlackCall): Promise<SlackAnswer> {
    const url = `${SLACK_ORIGIN}/api/${method}`;
    if (!slackUrlAllowed(url)) throw new Error('A Slack request was refused: the method is not one Islestone calls.');
    const headers: Record<string, string> = { Accept: 'application/json' };
    if ('token' in call.auth) headers.Authorization = `Bearer ${call.auth.token}`;
    else headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(call.auth.clientId)}:${encodeURIComponent(call.auth.clientSecret)}`).toString('base64')}`;
    let body: string | undefined;
    if (call.json) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        body = JSON.stringify(call.json);
    } else if (call.form) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = new URLSearchParams(call.form).toString();
    }
    const res = await safeFetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(SLACK_TIMEOUT_MS) });
    return interpretSlackResponse(res);
}

/** Read Slack's answer once: a capped body, parsed JSON, and the classification every call shares. */
export async function interpretSlackResponse(res: Response): Promise<SlackAnswer> {
    if (res.status === 429) {
        const after = Number(res.headers.get('retry-after'));
        throw new IntegrationRateLimitedError(Number.isFinite(after) && after > 0 ? after : null);
    }
    if (res.status === 401 || res.status === 403) throw new IntegrationAuthError(res.status, null);
    if (res.status >= 500) throw new ProviderHttpError(res.status);
    const text = await readCappedBody(res, SLACK_JSON_MAX_BYTES);
    let json: unknown = null;
    try {
        json = JSON.parse(text) as unknown;
    } catch {
        throw new ProviderHttpError(res.status);
    }
    if (!json || typeof json !== 'object') throw new ProviderHttpError(res.status);
    const answer = json as Record<string, unknown>;
    if (answer.ok === true) return { ok: true, json: answer };
    const code = typeof answer.error === 'string' && ERROR_CODE.test(answer.error) ? answer.error : 'unrecognised';
    if (SLACK_CREDENTIAL_ERRORS.has(code)) throw new IntegrationAuthError(res.status, code);
    if (code === 'ratelimited') throw new IntegrationRateLimitedError(null);
    return { ok: false, error: code };
}
