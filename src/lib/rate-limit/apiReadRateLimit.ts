/**
 * Edge-runtime read-rate-limit for tenant-scoped GET API routes.
 *
 * GAP-17. The preset (`API_READ_LIMIT`) lives in
 * `src/lib/security/rate-limit.ts` so all rate-limit budgets share
 * one source of truth. This module is the Edge-runtime *enforcement*
 * surface: it mirrors `authRateLimit.ts` (same Upstash + in-memory
 * fallback shape, same fail-open posture) and is invoked from
 * `src/middleware.ts` before tenant-scoped GETs reach a route
 * handler.
 *
 * Why a separate module from authRateLimit:
 *   - Different bucket key (tenant-scoped vs auth-flow-scoped).
 *   - Different exclusion logic (health/docs paths).
 *   - Different limits (120/min vs 10/30/60 by auth tier).
 *   Sharing one file would force a switch on `pathname` that smears
 *   two unrelated policies together.
 *
 * Why no preset re-export here: the limit values are a runtime
 * construction concern and live in `src/lib/security/rate-limit.ts`
 * with the rest of the presets (`API_MUTATION_LIMIT`,
 * `LOGIN_LIMIT`, …). Importing the constant here keeps the numbers
 * in one place; if a future PR tunes the limit, it lands in the
 * presets file and this module picks it up automatically.
 */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { env } from '@/env';
import { API_READ_LIMIT, type RateLimitConfig } from '@/lib/security/rate-limit';
import { edgeLogger } from '@/lib/observability/edge-logger';

// ─── Exclusions ─────────────────────────────────────────────────────
//
// Paths that the read-tier MUST NOT throttle even when matched by
// the GET-on-/api shape. Keep this list narrow and exact-match-prefix
// — overbroad exclusions would create gaps in the rate-limit shield.

const EXCLUDED_PATHS: readonly string[] = [
    // Health/probe endpoints — operators need these to work even
    // when an attacker is hammering the API.
    '/api/health',
    '/api/livez',
    '/api/readyz',
    // Future API documentation surface (per GAP-17 spec). Not a
    // current route, but listing here means adding it later doesn't
    // require touching this module.
    '/api/docs',
];

/**
 * Match logic for the read tier. Exposed for tests + reuse — the
 * middleware calls this to decide whether to invoke the rate-limit
 * check at all.
 *
 * Subject to throttle:
 *   - GET requests on /api/t/<slug>/...
 *
 * Not subject:
 *   - Non-GET methods (mutations have their own tier via withApiErrorHandling)
 *   - Anything not under /api/t/
 *   - Anything in EXCLUDED_PATHS (health probes, /api/docs)
 *
 * The exclusion check uses prefix-match against `path` or `path + '/'`
 * so `/api/health` matches but `/api/healthcheck` does not.
 */
export function isApiReadRateLimited(method: string, pathname: string): boolean {
    if (method !== 'GET') return false;
    if (!pathname.startsWith('/api/t/')) return false;
    for (const excluded of EXCLUDED_PATHS) {
        if (pathname === excluded || pathname.startsWith(excluded + '/')) {
            return false;
        }
    }
    return true;
}

/**
 * Extract the tenant slug from a `/api/t/<slug>/...` path.
 * Returns null when the shape doesn't match (caller should never
 * call this for non-tenant paths; we return null defensively rather
 * than throwing so the middleware path stays simple).
 */
export function extractTenantSlug(pathname: string): string | null {
    const m = pathname.match(/^\/api\/t\/([^/]+)/);
    return m?.[1] ?? null;
}

// ─── Upstash + memory-fallback infrastructure ──────────────────────
//
// Mirrors authRateLimit.ts: Upstash for production multi-replica
// correctness, in-memory Map for local dev / test. Same fail-open
// posture — Upstash outage doesn't take down the API.

const _memoryCache = new Map<string, { count: number; resetAt: number }>();

let _redis: Redis | null = null;
/** One Upstash limiter per budget (the read tier's, and since 5.2a the API key containment bucket's). */
const _limiters = new Map<string, Ratelimit>();
let _initialized = false;

function init() {
    if (_initialized) return;
    _initialized = true;
    if (env.RATE_LIMIT_MODE !== 'upstash') return;
    try {
        _redis = new Redis({
            // Through the env module, not `Redis.fromEnv()`, which reads
            // `process.env` itself (Islestone's env rule). In production,
            // `src/env.ts` refuses `upstash` without both values (issue #17).
            url: env.UPSTASH_REDIS_REST_URL ?? '',
            token: env.UPSTASH_REDIS_REST_TOKEN ?? '',
        });
    } catch (err) {
        edgeLogger.error('Failed to initialize Upstash for API read rate limit', {
            component: 'rate-limit',
            err: String(err),
        });
    }
}

function limiterFor(config: RateLimitConfig): Ratelimit | null {
    if (!_redis) return null;
    const id = `${config.maxAttempts}:${config.windowMs}`;
    let limiter = _limiters.get(id);
    if (!limiter) {
        limiter = new Ratelimit({
            redis: _redis,
            limiter: Ratelimit.slidingWindow(config.maxAttempts, `${config.windowMs} ms`),
            prefix: config === API_READ_LIMIT ? 'rl:api-read' : `rl:api-read:${id}`,
        });
        _limiters.set(id, limiter);
    }
    return limiter;
}

function getClientIp(req: NextRequest): string {
    const fwd = req.headers.get('x-forwarded-for');
    if (fwd) {
        const first = fwd.split(',')[0]?.trim();
        if (first) return first;
    }
    return req.headers.get('x-real-ip')?.trim() || '127.0.0.1';
}

/**
 * Build the read-tier key.
 *
 *   rl:api-read:t:<tenantSlug>:ip:<ip>:u:<userId|anon>
 *
 * Tenant-slug is part of the key namespace so a user with the same
 * IP across two tenants gets two independent budgets. Per-tenant
 * scoping is the spec; per-user-per-tenant is more precise without
 * making one user starve coworkers.
 */
function buildKey(tenantSlug: string | null, ip: string, userId: string | null): string {
    return `rl:api-read:t:${tenantSlug ?? 'unknown'}:ip:${ip}:u:${userId ?? 'anon'}`;
}

interface ReadCheck {
    ok: boolean;
    limit: number;
    remaining: number;
    /** Unix-ms timestamp at which the window resets. */
    reset: number;
    /** Seconds until the window resets (1+ when blocked). */
    retryAfter: number;
}

function checkMemory(key: string, config: RateLimitConfig): ReadCheck {
    const now = Date.now();
    let record = _memoryCache.get(key);
    if (!record || now > record.resetAt) {
        record = { count: 0, resetAt: now + config.windowMs };
    }
    record.count++;
    _memoryCache.set(key, record);
    const remaining = Math.max(0, config.maxAttempts - record.count);
    const ok = record.count <= config.maxAttempts;
    return {
        ok,
        limit: config.maxAttempts,
        remaining,
        reset: record.resetAt,
        retryAfter: ok ? 0 : Math.max(1, Math.ceil((record.resetAt - now) / 1000)),
    };
}

// Test-only — clears the memory store. Exported via a defined name
// rather than re-exposing _memoryCache so the production callsites
// can't reach it accidentally.
export function _clearApiReadRateLimitMemory(): void {
    _memoryCache.clear();
    _initialized = false;
    _redis = null;
    _limiters.clear();
}

/**
 * Bypass predicate. Mirror of `authRateLimit.ts`'s gates so the
 * read tier honours the same operator + test escape hatches and
 * doesn't surprise contributors who already know the convention.
 */
function isBypassed(): boolean {
    if (env.RATE_LIMIT_ENABLED === '0') return true;
    if (env.AUTH_TEST_MODE === '1') return true;
    if (env.NEXT_TEST_MODE === '1') return true;
    return false;
}

export interface ApiReadRateLimitResult {
    ok: boolean;
    /** Pre-built 429 response when blocked; absent when allowed. */
    response?: NextResponse;
}

/**
 * Enforce the read-tier rate limit. Called from middleware after
 * the JWT is verified and the tenant-access gate has passed.
 *
 * Fail-open: if Upstash throws, we let the request through and log
 * it. Same posture as authRateLimit — a Redis outage shouldn't
 * brown out the API.
 */
export async function checkApiReadRateLimit(
    req: NextRequest,
    userId: string | null,
    tenantSlug: string | null,
    /**
     * The budget, the read tier's by default. Sub-phase 5.2a passes
     * `API_KEY_IP_LIMIT` for the containment bucket of key-bearing `/api/v1/`
     * requests (owner decision 650: 600 a minute per address).
     */
    config: RateLimitConfig = API_READ_LIMIT,
): Promise<ApiReadRateLimitResult> {
    if (isBypassed()) return { ok: true };

    init();
    const ip = getClientIp(req);
    const key = buildKey(tenantSlug, ip, userId);
    const limiter = env.RATE_LIMIT_MODE === 'upstash' ? limiterFor(config) : null;

    let check: ReadCheck;
    try {
        if (!limiter) {
            check = checkMemory(key, config);
        } else {
            const r = await limiter.limit(key);
            check = {
                ok: r.success,
                limit: r.limit,
                remaining: r.remaining,
                reset: r.reset,
                retryAfter: r.success
                    ? 0
                    : Math.max(1, Math.ceil((r.reset - Date.now()) / 1000)),
            };
        }
    } catch (err) {
        edgeLogger.error('API read rate limit exception, failing open', {
            component: 'rate-limit',
            err: String(err),
        });
        return { ok: true };
    }

    if (!check.ok) {
        edgeLogger.warn('API read rate limit exceeded', {
            component: 'rate-limit',
            scope: 'api-read',
            tenantSlug: tenantSlug ?? '(unknown)',
            // Don't log the IP at warn level — it's PII. The
            // request-id stamped by middleware on every response
            // ties this back to the offending caller in logs.
        });
        return {
            ok: false,
            response: NextResponse.json(
                {
                    error: {
                        code: 'RATE_LIMITED',
                        scope: 'api-read',
                        message: `Too many read requests. Retry after ${check.retryAfter} seconds.`,
                        retryAfterSeconds: check.retryAfter,
                    },
                },
                {
                    status: 429,
                    headers: {
                        'Retry-After': String(check.retryAfter),
                        'X-RateLimit-Limit': String(check.limit),
                        'X-RateLimit-Remaining': '0',
                        'X-RateLimit-Reset': String(check.reset),
                    },
                },
            ),
        };
    }

    return { ok: true };
}
