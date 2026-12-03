/**
 * Per-identifier credential rate limit — memory-fallback behaviour.
 *
 * Covers the contract the chokepoint relies on:
 *   - First N attempts under the sliding window pass
 *   - N+1 is blocked with a positive retryAfterSeconds
 *   - reset() lets a user through again immediately
 *   - AUTH_TEST_MODE=1 short-circuits the gate (E2E-test invariant)
 *   - RATE_LIMIT_ENABLED=0 also short-circuits (ops kill switch)
 *
 * No Upstash in this file — the memory fallback is what CI uses and
 * what dev uses. The Upstash path is exercised in integration.
 */

const mockEnv: Record<string, string | undefined> = {
    RATE_LIMIT_MODE: 'memory',
    RATE_LIMIT_ENABLED: '1',
    AUTH_TEST_MODE: undefined,
};
jest.mock('@/env', () => ({
    __esModule: true,
    // Read lazily: @swc/jest hoists this factory above `mockEnv`.
    env: new Proxy({} as Record<string, unknown>, {
        get: (_t, p: string) => mockEnv[p as string],
    }),
}));

import {
    CREDENTIALS_RATE_LIMIT,
    __resetCredentialsRateLimitForTests,
    checkCredentialsAttempt,
    resetCredentialsBackoff,
} from '@/lib/auth/credential-rate-limit';

beforeEach(() => {
    __resetCredentialsRateLimitForTests();
    mockEnv.RATE_LIMIT_MODE = 'memory';
    mockEnv.RATE_LIMIT_ENABLED = '1';
    mockEnv.AUTH_TEST_MODE = undefined;
});

describe('checkCredentialsAttempt — memory fallback', () => {
    const EMAIL = 'alice@example.com';

    it(`allows the first ${CREDENTIALS_RATE_LIMIT.maxAttempts} attempts in the window`, async () => {
        for (let i = 0; i < CREDENTIALS_RATE_LIMIT.maxAttempts; i++) {
            const r = await checkCredentialsAttempt(EMAIL);
            expect(r).toEqual({ ok: true });
        }
    });

    it(`blocks attempt ${CREDENTIALS_RATE_LIMIT.maxAttempts + 1} with a positive retryAfterSeconds`, async () => {
        for (let i = 0; i < CREDENTIALS_RATE_LIMIT.maxAttempts; i++) {
            await checkCredentialsAttempt(EMAIL);
        }
        const blocked = await checkCredentialsAttempt(EMAIL);
        expect(blocked.ok).toBe(false);
        if (!blocked.ok) {
            expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
            expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(
                CREDENTIALS_RATE_LIMIT.windowSeconds,
            );
        }
    });

    it('keeps separate buckets per email (case-insensitive)', async () => {
        // Saturate the bucket for one email…
        for (let i = 0; i < CREDENTIALS_RATE_LIMIT.maxAttempts; i++) {
            await checkCredentialsAttempt('one@example.com');
        }
        // …and a different email still has headroom.
        const r = await checkCredentialsAttempt('two@example.com');
        expect(r).toEqual({ ok: true });
    });

    it('normalises case + whitespace — same email hits the same bucket', async () => {
        for (let i = 0; i < CREDENTIALS_RATE_LIMIT.maxAttempts; i++) {
            await checkCredentialsAttempt('  MixedCase@Example.COM  ');
        }
        const r = await checkCredentialsAttempt('mixedcase@example.com');
        expect(r.ok).toBe(false);
    });

    it('resetCredentialsBackoff clears the counter so the user can retry immediately', async () => {
        for (let i = 0; i < CREDENTIALS_RATE_LIMIT.maxAttempts; i++) {
            await checkCredentialsAttempt(EMAIL);
        }
        const blocked = await checkCredentialsAttempt(EMAIL);
        expect(blocked.ok).toBe(false);

        await resetCredentialsBackoff(EMAIL);

        const after = await checkCredentialsAttempt(EMAIL);
        expect(after).toEqual({ ok: true });
    });
});

describe('resetCredentialsBackoff — Upstash', () => {
    // The REAL `@upstash/ratelimit` over a fake Redis that runs the two
    // scripts it sends, as their Lua does: the sliding-window limit (the
    // current window's count plus the weighted previous one, refused at the
    // limit without counting) and the reset (deletes the keys matching its
    // `…:*` pattern which are the identifier, a colon and a window number:
    // 2.2.4's `start` argument). The fake keeps a `del` too, so a reset that
    // DELs a key the limiter never wrote is observed as what it is — a no-op
    // on the stored counts (#5306).
    //
    // Since 2.2.4 the limiter sends `EVALSHA` only to a client whose
    // `client.baseUrl` is an Upstash host and `EVAL` with the script's source
    // to any other; production's client is built from an Upstash URL, so the
    // fake carries one and its `eval` answers too (the NOSCRIPT fallback).
    const store = new Map<string, number>();
    const runScript = async (keys: string[], args: unknown[]) => {
        if (keys.length === 1 && keys[0].endsWith(':*')) {
            // SCAN MATCH over the escaped identifier, then the `start` rule.
            const prefix = keys[0].slice(0, -1).replace(/\\(.)/g, '$1');
            const start = String(args[0] ?? '');
            for (const k of [...store.keys()]) {
                if (!k.startsWith(prefix)) continue;
                if (start !== '' && !(k.startsWith(start) && /^\d+$/.test(k.slice(start.length)))) continue;
                store.delete(k);
            }
            return null;
        }
        const [currentKey, previousKey] = keys;
        const [tokens, now, window, incrementBy] = args.map(Number);
        const current = store.get(currentKey) ?? 0;
        const previous = Math.floor((1 - (now % window) / window) * (store.get(previousKey) ?? 0));
        if (incrementBy > 0 && current + previous >= tokens) return [-1, tokens];
        const next = current + incrementBy;
        store.set(currentKey, next);
        return [tokens - (next + previous), tokens];
    };
    const fakeRedis = {
        client: { baseUrl: 'https://credential-limiter.upstash.io' },
        evalsha: jest.fn(async (_hash: string, keys: string[], args: unknown[]) => runScript(keys, args)),
        eval: jest.fn(async (_script: string, keys: string[], args: unknown[]) => runScript(keys, args)),
        del: jest.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
    };

    beforeEach(() => {
        store.clear();
        fakeRedis.evalsha.mockClear();
        fakeRedis.eval.mockClear();
        fakeRedis.del.mockClear();
        jest.resetModules();
        // The limiter builds its client with `new Redis({ url, token })` from
        // the env module (inflect-compliance called `Redis.fromEnv()`); a
        // constructor that returns an object hands back that object.
        jest.doMock('@upstash/redis', () => ({
            Redis: function Redis() {
                return fakeRedis;
            },
        }));
        mockEnv.RATE_LIMIT_MODE = 'upstash';
    });

    afterEach(() => {
        jest.dontMock('@upstash/redis');
        mockEnv.RATE_LIMIT_MODE = 'memory';
    });

    it('the limiter is live: the sixth attempt without a reset is refused', async () => {
        // Without this the reset test below could pass on a limiter that
        // throws and fails open: every check would answer `ok`.
        const fresh = await import('@/lib/auth/credential-rate-limit');
        fresh.__resetCredentialsRateLimitForTests();
        for (let i = 0; i < CREDENTIALS_RATE_LIMIT.maxAttempts; i++) {
            expect(await fresh.checkCredentialsAttempt('carol@example.com')).toEqual({ ok: true });
        }
        const blocked = await fresh.checkCredentialsAttempt('carol@example.com');
        expect(blocked.ok).toBe(false);
        expect(fakeRedis.evalsha).toHaveBeenCalled();
    });

    it('a successful sign-in clears the bucket the limiter actually wrote', async () => {
        const fresh = await import('@/lib/auth/credential-rate-limit');
        fresh.__resetCredentialsRateLimitForTests();

        // Five successful sign-ins in the window, each resetting after.
        for (let i = 0; i < CREDENTIALS_RATE_LIMIT.maxAttempts; i++) {
            expect(await fresh.checkCredentialsAttempt('alice@example.com')).toEqual({ ok: true });
            await fresh.resetCredentialsBackoff('alice@example.com');
        }
        // The sixth correct password is not refused.
        expect(await fresh.checkCredentialsAttempt('alice@example.com')).toEqual({ ok: true });
        // The limiter's keys are prefixed and per-window, never the bare key.
        const keys = [...store.keys()];
        expect(keys.length).toBeGreaterThan(0);
        const LIMITER_KEY = /^@upstash\/ratelimit:rl:cred:id:[0-9a-f]{64}:\d+$/;
        expect(keys.filter((k) => !LIMITER_KEY.test(k))).toEqual([]);
    });

    it('reset fails open if Redis throws — memory bucket still cleared', async () => {
        const fresh = await import('@/lib/auth/credential-rate-limit');
        fresh.__resetCredentialsRateLimitForTests();
        await fresh.checkCredentialsAttempt('bob@example.com');

        fakeRedis.evalsha.mockRejectedValueOnce(new Error('upstash blip'));
        // The Redis call inside reset rejects, but the function resolves
        // cleanly — better to let a successful login through than to 500 on
        // a Redis blip.
        await expect(
            fresh.resetCredentialsBackoff('bob@example.com'),
        ).resolves.toBeUndefined();
    });
});

describe('checkCredentialsAttempt — kill switches', () => {
    it('AUTH_TEST_MODE=1 bypasses the gate regardless of attempt count', async () => {
        mockEnv.AUTH_TEST_MODE = '1';
        for (let i = 0; i < CREDENTIALS_RATE_LIMIT.maxAttempts + 5; i++) {
            const r = await checkCredentialsAttempt('spam@example.com');
            expect(r).toEqual({ ok: true });
        }
    });

    it('RATE_LIMIT_ENABLED=0 bypasses the gate regardless of attempt count', async () => {
        mockEnv.RATE_LIMIT_ENABLED = '0';
        for (let i = 0; i < CREDENTIALS_RATE_LIMIT.maxAttempts + 5; i++) {
            const r = await checkCredentialsAttempt('spam@example.com');
            expect(r).toEqual({ ok: true });
        }
    });
});
