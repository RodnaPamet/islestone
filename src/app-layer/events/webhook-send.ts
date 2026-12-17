/**
 * The one outbound request of a webhook delivery attempt (sub-phase 5.2c;
 * docs/porting/maps/5.2.md, "The engine" and rule 15). A curated sink of
 * `tests/guards/ssrf-egress-coverage.test.ts`: the URL is one a person typed,
 * so it goes through `safeFetch` and nothing else — https only, every
 * resolved address checked public at the time of the request and the
 * connection pinned to it (DNS rebinding refused), no redirect followed.
 *
 * Ten seconds an attempt, the response's status read and at most 1 KB of its
 * body taken and dropped: never stored, logged or returned. What comes back
 * is the status, a 429's `Retry-After`, or why there was no answer.
 *
 * Written fresh for Islestone.
 */
import { RedirectNotAllowedError, safeFetch, SsrfBlockedError, SsrfUnresolvableHostError } from '@/app-layer/automation/webhook-safety';
import { parseRetryAfter, type AttemptFailure } from '@/lib/webhooks/retry';
import { WEBHOOK_LIMITS } from '@/lib/webhooks/types';

export type WebhookSendResult = { kind: 'answered'; status: number; retryAfterMs: number | null } | { kind: 'failed'; failure: AttemptFailure };

/** Read at most `max` bytes of a body, then let it go. */
async function dropBody(res: Response, max: number): Promise<void> {
    const reader = res.body?.getReader();
    if (!reader) return;
    let read = 0;
    try {
        while (read < max) {
            const { done, value } = await reader.read();
            if (done) break;
            read += value.byteLength;
        }
    } catch {
        // The status is what counts; a body that breaks off changes nothing.
    } finally {
        await reader.cancel().catch(() => undefined);
    }
}

function isTimeout(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
    const cause = (err as { cause?: unknown }).cause;
    return cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError');
}

/** POST one delivery's body with its headers. Never throws. */
export async function sendWebhookRequest(url: string, headers: Record<string, string>, body: string, now: Date): Promise<WebhookSendResult> {
    try {
        const res = await safeFetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(WEBHOOK_LIMITS.attemptTimeoutMs) });
        await dropBody(res, WEBHOOK_LIMITS.responseReadBytes);
        return { kind: 'answered', status: res.status, retryAfterMs: res.status === 429 ? parseRetryAfter(res.headers.get('retry-after'), now) : null };
    } catch (err) {
        // A name that does not resolve may be a resolver's bad night: tried again.
        if (err instanceof SsrfUnresolvableHostError) return { kind: 'failed', failure: 'CONNECTION_FAILED' };
        if (err instanceof SsrfBlockedError) return { kind: 'failed', failure: 'URL_REFUSED' };
        if (err instanceof RedirectNotAllowedError) return { kind: 'failed', failure: 'REDIRECT_REFUSED' };
        if (isTimeout(err)) return { kind: 'failed', failure: 'TIMED_OUT' };
        return { kind: 'failed', failure: 'CONNECTION_FAILED' };
    }
}
