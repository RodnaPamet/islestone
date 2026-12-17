/**
 * Slack's `response_url`, the one server-supplied URL chat follows (sub-phase
 * 5.4a; the map's "Egress" and rule 19).
 *
 * A message shortcut and a slash command carry a `response_url` that answers
 * the person privately (an ephemeral message), at most five times in 30
 * minutes. It is the payload's value, so it is pinned before it is ever
 * called: https, exactly the host `hooks.slack.com`, no credentials, no
 * port, a path under `/actions/` or `/commands/`, at most 512 characters.
 * Anything else is refused and never fetched. The post itself goes through
 * `safeFetch` (`providers/chat/response-url.ts`, an SSRF sink row).
 *
 * Pattern only, no code copied: the Chat SDK's `isTrustedSlackResponseUrl`
 * (`packages/adapter-slack/src/index.ts` L120–160 at
 * 3d7ac6f85c8fc8f1b79c0a54f246652e8d25f63b, MIT), narrowed to the one host.
 * Pure; client-safe. Written fresh for Islestone.
 */
export const SLACK_RESPONSE_URL_HOST = 'hooks.slack.com';
const PATH = /^\/(actions|commands)\/[A-Za-z0-9_/-]{1,400}$/;

export function isTrustedSlackResponseUrl(raw: unknown): raw is string {
    if (typeof raw !== 'string' || raw.length > 512) return false;
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return false;
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
    if (url.hostname !== SLACK_RESPONSE_URL_HOST) return false;
    if (url.search || url.hash) return false;
    return PATH.test(url.pathname);
}
