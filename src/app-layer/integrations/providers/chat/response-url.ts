/**
 * A post to a Slack payload's `response_url` (sub-phase 5.4a; the map's
 * "Egress" and rule 19): the person's private answer to a shortcut or a
 * command ("Link your Islestone account", a refusal), posted after the
 * interaction was acknowledged.
 *
 * The URL is the payload's value, so it is pinned first
 * (`isTrustedSlackResponseUrl`: https, exactly `hooks.slack.com`, no
 * credentials, port, query or fragment) and refused without a request
 * otherwise; then it goes through `safeFetch` (resolved at use, pinned, no
 * redirect), 5 seconds, the answer's body capped and dropped. Slack allows
 * five posts a URL in 30 minutes; Islestone posts once. An SSRF sink row in
 * `tests/guards/ssrf-egress-coverage.test.ts`.
 *
 * Server-only. Written fresh for Islestone.
 */
import { safeFetch } from '@/app-layer/automation/webhook-safety';
import { isTrustedSlackResponseUrl } from '@/lib/chat/slack/response-url';
import { readCappedBody } from '@/lib/intake/public/capped-body';

export async function postToSlackResponseUrl(responseUrl: string | undefined, message: Record<string, unknown>): Promise<boolean> {
    if (!isTrustedSlackResponseUrl(responseUrl)) return false;
    try {
        const res = await safeFetch(responseUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ ...message, response_type: 'ephemeral', replace_original: false }),
            signal: AbortSignal.timeout(5_000),
        });
        await readCappedBody(res, 16 * 1024).catch(() => '');
        return res.ok;
    } catch {
        return false;
    }
}
