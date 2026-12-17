/**
 * The one outbound request of a delivery attempt (sub-phase 5.2c): through
 * `safeFetch` and nothing else, each refusal and failure named, the body
 * never kept, a 429's Retry-After read.
 */
const mockSafeFetch = jest.fn();
jest.mock('@/app-layer/automation/webhook-safety', () => {
    const actual = jest.requireActual('@/app-layer/automation/webhook-safety');
    return { ...actual, safeFetch: (...args: unknown[]) => mockSafeFetch(...args) };
});

import { RedirectNotAllowedError, SsrfBlockedError, SsrfUnresolvableHostError } from '@/app-layer/automation/webhook-safety';
import { sendWebhookRequest } from '@/app-layer/events/webhook-send';

const NOW = new Date('2026-12-01T10:00:00Z');

beforeEach(() => mockSafeFetch.mockReset());

describe('sendWebhookRequest', () => {
    it('POSTs the body with its headers through safeFetch, with a timeout', async () => {
        mockSafeFetch.mockResolvedValue(new Response(null, { status: 204 }));
        const out = await sendWebhookRequest('https://hooks.example.com/x', { 'webhook-id': 'whd_1' }, '{"a":1}', NOW);
        expect(out).toEqual({ kind: 'answered', status: 204, retryAfterMs: null });
        const [url, init] = mockSafeFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe('https://hooks.example.com/x');
        expect(init.method).toBe('POST');
        expect(init.body).toBe('{"a":1}');
        expect(init.headers).toEqual({ 'webhook-id': 'whd_1' });
        expect(init.signal).toBeInstanceOf(AbortSignal);
    });

    it("reads a 429's Retry-After and nothing from other answers", async () => {
        mockSafeFetch.mockResolvedValueOnce(new Response('slow down', { status: 429, headers: { 'Retry-After': '90' } }));
        expect(await sendWebhookRequest('https://h.example.com', {}, '{}', NOW)).toEqual({ kind: 'answered', status: 429, retryAfterMs: 90_000 });
        mockSafeFetch.mockResolvedValueOnce(new Response('oops', { status: 503, headers: { 'Retry-After': '90' } }));
        expect(await sendWebhookRequest('https://h.example.com', {}, '{}', NOW)).toEqual({ kind: 'answered', status: 503, retryAfterMs: null });
    });

    it('names a refused address, a redirect, a timeout and a connection failure', async () => {
        mockSafeFetch.mockRejectedValueOnce(new SsrfBlockedError('private address 10.0.0.1'));
        expect(await sendWebhookRequest('https://h.example.com', {}, '{}', NOW)).toEqual({ kind: 'failed', failure: 'URL_REFUSED' });
        mockSafeFetch.mockRejectedValueOnce(new RedirectNotAllowedError(302, 'https://elsewhere.example.com'));
        expect(await sendWebhookRequest('https://h.example.com', {}, '{}', NOW)).toEqual({ kind: 'failed', failure: 'REDIRECT_REFUSED' });
        mockSafeFetch.mockRejectedValueOnce(new SsrfUnresolvableHostError('h.example.com'));
        expect(await sendWebhookRequest('https://h.example.com', {}, '{}', NOW)).toEqual({ kind: 'failed', failure: 'CONNECTION_FAILED' });
        mockSafeFetch.mockRejectedValueOnce(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
        expect(await sendWebhookRequest('https://h.example.com', {}, '{}', NOW)).toEqual({ kind: 'failed', failure: 'TIMED_OUT' });
        mockSafeFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
        expect(await sendWebhookRequest('https://h.example.com', {}, '{}', NOW)).toEqual({ kind: 'failed', failure: 'CONNECTION_FAILED' });
    });

    it('reads at most 1 KB of a large answer and lets the rest go', async () => {
        let pulled = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulled += 1;
                controller.enqueue(new Uint8Array(512));
                if (pulled > 1000) controller.close();
            },
        });
        mockSafeFetch.mockResolvedValue(new Response(body, { status: 200 }));
        expect(await sendWebhookRequest('https://h.example.com', {}, '{}', NOW)).toEqual({ kind: 'answered', status: 200, retryAfterMs: null });
        expect(pulled).toBeLessThan(10);
    });
});
