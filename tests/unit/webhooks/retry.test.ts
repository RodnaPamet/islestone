/**
 * When a webhook delivery is tried again (sub-phase 5.2c): the verdicts, the
 * schedule with its ±20 % jitter (a property over every attempt and random
 * value), `Retry-After` and the settle plan the delivery job writes.
 */
import fc from 'fast-check';

import { planSettle } from '@/app-layer/usecases/webhook-delivery';
import {
    parseRetryAfter,
    retryDelayMs,
    verdictOfFailure,
    verdictOfStatus,
    WEBHOOK_MAX_ATTEMPTS,
    WEBHOOK_RETRY_AFTER_MAX_MS,
    WEBHOOK_RETRY_DELAYS_MS,
    WEBHOOK_RETRY_JITTER,
} from '@/lib/webhooks/retry';

const MIN = 60_000;
const HOUR = 60 * MIN;

describe('verdicts', () => {
    it('succeeds on any 2xx', () => {
        for (const s of [200, 201, 202, 204, 299]) expect(verdictOfStatus(s)).toEqual({ kind: 'SUCCEEDED' });
    });

    it('tries again on 408, 425, 429 and every 5xx', () => {
        for (const s of [408, 425, 429, 500, 502, 503, 504, 599]) expect(verdictOfStatus(s)).toEqual({ kind: 'RETRY', failure: 'HTTP_STATUS' });
    });

    it('takes every other answer as final', () => {
        for (const s of [100, 301, 302, 400, 401, 403, 404, 409, 410, 413, 422, 426, 451, 600]) expect(verdictOfStatus(s)).toEqual({ kind: 'FINAL', failure: 'HTTP_STATUS' });
    });

    it('tries a timeout and a connection failure again, never a refused URL or a redirect', () => {
        expect(verdictOfFailure('TIMED_OUT')).toEqual({ kind: 'RETRY', failure: 'TIMED_OUT' });
        expect(verdictOfFailure('CONNECTION_FAILED')).toEqual({ kind: 'RETRY', failure: 'CONNECTION_FAILED' });
        expect(verdictOfFailure('URL_REFUSED')).toEqual({ kind: 'FINAL', failure: 'URL_REFUSED' });
        expect(verdictOfFailure('REDIRECT_REFUSED')).toEqual({ kind: 'FINAL', failure: 'REDIRECT_REFUSED' });
    });
});

describe('the schedule', () => {
    it('is now, then 1 minute, 5, 15, 1 hour, 3, 6 and 12: eight attempts', () => {
        expect(WEBHOOK_MAX_ATTEMPTS).toBe(8);
        expect(WEBHOOK_RETRY_DELAYS_MS).toEqual([MIN, 5 * MIN, 15 * MIN, HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR]);
        expect(WEBHOOK_RETRY_JITTER).toBe(0.2);
        // With no jitter (random 0.5) the delays are the schedule's.
        expect([1, 2, 3, 4, 5, 6, 7].map((a) => retryDelayMs(a, 0.5))).toEqual(WEBHOOK_RETRY_DELAYS_MS);
        expect(retryDelayMs(8, 0.5)).toBeNull();
    });

    it('moves every delay by at most 20 % either way, and reaches both ends', () => {
        fc.assert(
            fc.property(fc.integer({ min: 1, max: WEBHOOK_MAX_ATTEMPTS - 1 }), fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }), (attempt, r) => {
                const base = WEBHOOK_RETRY_DELAYS_MS[attempt - 1]!;
                const d = retryDelayMs(attempt, r)!;
                expect(d).toBeGreaterThanOrEqual(Math.floor(base * 0.8));
                expect(d).toBeLessThanOrEqual(Math.ceil(base * 1.2));
            }),
        );
        expect(retryDelayMs(1, 0)).toBe(0.8 * MIN);
        expect(retryDelayMs(7, 1)).toBe(51_840_000); // 12 hours × 1.2
    });

    it('rises with the attempt whatever the jitter: no attempt waits less than the one before at its least', () => {
        fc.assert(
            fc.property(fc.integer({ min: 1, max: WEBHOOK_MAX_ATTEMPTS - 2 }), fc.double({ min: 0, max: 1, noNaN: true }), fc.double({ min: 0, max: 1, noNaN: true }), (a, r1, r2) => {
                // 1.2 × each delay is below 0.8 × the next (every step is at least 3×).
                expect(retryDelayMs(a + 1, r2)!).toBeGreaterThan(retryDelayMs(a, r1)!);
            }),
        );
    });

    it('spans about a day over eight attempts', () => {
        const total = WEBHOOK_RETRY_DELAYS_MS.reduce((n, d) => n + d, 0);
        expect(total / HOUR).toBeCloseTo(22.35, 1);
    });

    it('honours Retry-After up to 6 hours, never sooner than the schedule', () => {
        expect(retryDelayMs(1, 0.5, 30 * MIN)).toBe(30 * MIN);
        expect(retryDelayMs(1, 0.5, 10_000)).toBe(MIN);
        expect(retryDelayMs(1, 0.5, 9 * HOUR)).toBe(WEBHOOK_RETRY_AFTER_MAX_MS);
        expect(retryDelayMs(7, 0.5, 9 * HOUR)).toBe(12 * HOUR);
        expect(retryDelayMs(8, 0.5, HOUR)).toBeNull();
    });

    it('reads Retry-After as seconds or an HTTP date, nothing else', () => {
        const now = new Date('2026-12-01T10:00:00Z');
        expect(parseRetryAfter('120', now)).toBe(120_000);
        expect(parseRetryAfter('Tue, 01 Dec 2026 10:05:00 GMT', now)).toBe(5 * MIN);
        expect(parseRetryAfter('Tue, 01 Dec 2026 09:00:00 GMT', now)).toBeNull();
        expect(parseRetryAfter('0', now)).toBeNull();
        expect(parseRetryAfter('-5', now)).toBeNull();
        expect(parseRetryAfter('soon', now)).toBeNull();
        expect(parseRetryAfter(null, now)).toBeNull();
    });
});

describe('the settle plan', () => {
    const now = new Date('2026-12-01T10:00:00Z');

    it('succeeds, fails at once on a final answer, or waits for the next attempt', () => {
        expect(planSettle({ kind: 'SUCCEEDED' }, 1, now, 0.5, null)).toEqual({ status: 'SUCCEEDED', failureCode: null, nextAttemptAt: null });
        expect(planSettle({ kind: 'FINAL', failure: 'HTTP_STATUS' }, 1, now, 0.5, null)).toEqual({ status: 'FAILED', failureCode: 'HTTP_STATUS', nextAttemptAt: null });
        expect(planSettle({ kind: 'RETRY', failure: 'TIMED_OUT' }, 3, now, 0.5, null)).toEqual({ status: 'PENDING', failureCode: null, nextAttemptAt: new Date(now.getTime() + 15 * MIN) });
    });

    it('fails as attempts exhausted after the eighth', () => {
        expect(planSettle({ kind: 'RETRY', failure: 'HTTP_STATUS' }, 8, now, 0.5, null)).toEqual({ status: 'FAILED', failureCode: 'ATTEMPTS_EXHAUSTED', nextAttemptAt: null });
    });
});
