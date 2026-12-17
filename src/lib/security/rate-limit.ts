/**
 * In-Memory Rate Limiter
 *
 * Simple sliding-window rate limiter for brute-force protection.
 * Uses a Map to track attempt timestamps per key (IP, userId, etc.).
 *
 * DESIGN: In-memory is appropriate for single-instance deployments.
 * For multi-instance, swap to Redis-backed limiter.
 *
 * This module is intentionally simple and dependency-free.
 *
 * ── NO TIMER, AND WHY (#4613) ──────────────────────────────────────────
 *
 * Stale keys are swept on a caller's turn, at most once per
 * `SWEEP_INTERVAL_MS`, instead of by a module-level `setInterval`. An
 * interval that is never cleared holds its callback, and the callback holds
 * this module's scope, for the life of the process. In a server that is one
 * module and harmless. Under Jest's in-band runner every test file loads its
 * own copy of this module, so every file that touched the limiter left a
 * five-minute interval behind that kept that file's whole module graph alive
 * to the end of the shard. Heap snapshots of a shard 7/7 file run locally and
 * of shard 2/7 on CI both traced retained test contexts to
 * `TimersList[300000] → Timeout → _onTimeout → this module`.
 *
 * The sweep also judges each key by ITS OWN window. The interval swept every
 * key with the window of whichever caller started it, so a one-minute preset
 * that ran first trimmed a one-hour login-failure history to its last minute
 * every five minutes, and a lockout counted over an hour was forgotten in
 * five.
 */

interface RateLimitEntry {
    timestamps: number[];
    /** The longest window this key has been counted over. A key is stale once nothing is inside it. */
    windowMs: number;
}

const store = new Map<string, RateLimitEntry>();

/** How often a caller's turn may also sweep stale keys. */
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
let lastSweepAt = 0;

/**
 * Drop every key with no attempt inside its own window, at most once per
 * `SWEEP_INTERVAL_MS`. Only whole keys go: a timestamp inside its key's window
 * is never touched here, so no decision can differ from one made without the
 * sweep — every check filters to its own window first.
 */
function sweepStale(now: number): void {
    if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
    lastSweepAt = now;
    for (const [key, entry] of store) {
        if (!entry.timestamps.some((t) => now - t < entry.windowMs)) store.delete(key);
    }
}

/** The key's entry, its window widened to `windowMs` if that is longer. */
function entryFor(key: string, windowMs: number): RateLimitEntry {
    const entry = store.get(key) ?? { timestamps: [], windowMs };
    if (windowMs > entry.windowMs) entry.windowMs = windowMs;
    return entry;
}

export interface RateLimitConfig {
    /** Maximum number of requests allowed in the window */
    maxAttempts: number;
    /** Window duration in milliseconds */
    windowMs: number;
    /** Optional: lockout duration in ms after max attempts exceeded */
    lockoutMs?: number;
}

export interface RateLimitResult {
    allowed: boolean;
    remaining: number;
    retryAfterMs: number;
}

/**
 * Check if a request is within rate limits.
 *
 * `units` charges several attempts at once, ALL OR NOTHING: either every unit
 * fits in the window and all are recorded, or none is and the request is
 * refused with the budget untouched. One JSON-RPC batch is the caller — charging
 * it one unit at a time would spend the remaining budget on the messages that
 * fit and then refuse the rest, so a client retrying a refused batch would find
 * less budget than it was refused with. With the default of 1 the behaviour is
 * exactly the single-attempt check every other caller relies on.
 *
 * @param key - Unique identifier (e.g., `mfa:${userId}`, `login:${ip}`)
 * @param config - Rate limit configuration
 * @param units - Attempts this request costs (default 1)
 * @returns Whether the request is allowed and how many attempts remain
 */
export function checkRateLimit(
    key: string,
    config: RateLimitConfig,
    units = 1,
): RateLimitResult {
    const now = Date.now();
    sweepStale(now);
    const entry = entryFor(key, config.windowMs);

    // Remove timestamps outside the window
    const windowStart = now - config.windowMs;
    entry.timestamps = entry.timestamps.filter(t => t > windowStart);

    // Check lockout: if last attempt was within lockout period and at max
    if (config.lockoutMs && entry.timestamps.length >= config.maxAttempts) {
        const lastAttempt = entry.timestamps[entry.timestamps.length - 1];
        const lockoutEnd = lastAttempt + config.lockoutMs;
        if (now < lockoutEnd) {
            return {
                allowed: false,
                remaining: 0,
                retryAfterMs: lockoutEnd - now,
            };
        }
        // Lockout expired, reset
        entry.timestamps = [];
    }

    if (entry.timestamps.length + units > config.maxAttempts) {
        store.set(key, entry);
        // The request fits once enough of the oldest attempts have left the
        // window to make room for all `units`. For one unit that is the oldest
        // attempt, as it always was. A charge larger than the whole budget can
        // never fit; a caller charging a batch bounds it first (6.2's MCP
        // route), and the window is the honest answer here.
        const freeingIndex = entry.timestamps.length + units - config.maxAttempts - 1;
        const freeingAt = entry.timestamps[Math.max(0, freeingIndex)];
        return {
            allowed: false,
            remaining: Math.max(0, config.maxAttempts - entry.timestamps.length),
            retryAfterMs:
                units > config.maxAttempts || freeingAt === undefined
                    ? config.windowMs
                    : freeingAt + config.windowMs - now,
        };
    }

    // Record this attempt — every unit of it.
    for (let i = 0; i < units; i += 1) entry.timestamps.push(now);
    store.set(key, entry);

    return {
        allowed: true,
        remaining: config.maxAttempts - entry.timestamps.length,
        retryAfterMs: 0,
    };
}

/**
 * Reset rate limit for a key (e.g., after successful auth).
 */
export function resetRateLimit(key: string): void {
    store.delete(key);
}

/**
 * For testing: clear all rate limit state.
 */
export function clearAllRateLimits(): void {
    store.clear();
    lastSweepAt = 0;
}

/** For testing: how many keys the limiter is holding, so a test can see the sweep. */
export function rateLimitKeyCount(): number {
    return store.size;
}

// ─── Preset Configurations ──────────────────────────────────────────
//
// Each preset encodes a policy choice. The numbers are not arbitrary —
// they balance user ergonomics against abuse resistance. Sizing rule
// of thumb:
//
//   sensitive auth flow   → small window, small budget, lockout
//   normal mutation       → per-minute window, moderate budget
//   highly privileged op  → hour window, tiny budget
//
// When you add a new preset, document the threat model in the JSDoc
// and prefer tighter-than-you-think limits — the middleware returns
// a clean 429 + Retry-After, not an opaque error.

/** MFA verify: 5 attempts per 15 minutes, 5 min lockout after exhaustion */
export const MFA_VERIFY_LIMIT: RateLimitConfig = {
    maxAttempts: 5,
    windowMs: 15 * 60 * 1000,     // 15 minutes
    lockoutMs: 5 * 60 * 1000,     // 5 minute lockout
};

/** MFA enrollment verify: 10 attempts per 15 minutes */
export const MFA_ENROLL_VERIFY_LIMIT: RateLimitConfig = {
    maxAttempts: 10,
    windowMs: 15 * 60 * 1000,
};

/**
 * Login (credentials / SSO callback / password reset):
 *   10 attempts per 15 minutes, 15 min lockout after exhaustion.
 *
 * Threat model: online password brute-force. The lockout doubles as
 * a back-pressure signal — an attacker spraying credentials across
 * thousands of accounts gets degraded throughput per IP even when
 * they rotate usernames, because the middleware keys by IP+userId
 * when available but falls back to IP alone for pre-authentication.
 */
export const LOGIN_LIMIT: RateLimitConfig = {
    maxAttempts: 10,
    windowMs: 15 * 60 * 1000,
    lockoutMs: 15 * 60 * 1000,
};

/**
 * General mutation API: 60 requests per minute per (IP, userId).
 *
 * Threat model: a compromised credential or a runaway client making
 * thousands of writes per second. The limit is intentionally
 * generous — normal interactive use doesn't come close (a user
 * filling a detail form might submit 2-3 writes per minute). Scripts
 * and tests that need higher throughput should use an API key with
 * a dedicated rate plan (future work), not share the interactive
 * budget.
 */
export const API_MUTATION_LIMIT: RateLimitConfig = {
    maxAttempts: 60,
    windowMs: 60 * 1000,
};

/**
 * General read API: 120 requests per minute per (IP, userId, tenantSlug).
 *
 * GAP-17. Applied at the Edge middleware to GET requests on
 * `/api/t/<slug>/...`, excluding health probes (`/api/health`,
 * `/api/livez`, `/api/readyz`) and `/api/docs`.
 *
 * Threat model: scraping / accidental overload — a runaway frontend
 * that fans out many list calls per page load, an abusive script
 * iterating filter combinations, or a compromised credential
 * scraping data. The limit is roughly 2× the mutation budget because
 * reads are cheaper, idempotent, and a normal page load can fan
 * out to 5-10 list endpoints (work items + projects + counts
 * + activity + …); 120/min comfortably covers that for a single
 * actor while still tripping a real scraper within seconds.
 *
 * Bucketing: per (IP, userId, tenantSlug) so a single user with a
 * runaway tab in tenant A doesn't burn the budget for the same user
 * in tenant B. The tenantSlug appears as a scope namespace in the
 * key, not as part of the identifier — meaning N users in one
 * tenant each get their own bucket, not a shared tenant pool.
 *
 * The actual enforcement lives in `src/lib/rate-limit/apiReadRateLimit.ts`
 * (Upstash + memory-fallback, mirrors `authRateLimit.ts`). This
 * preset is the single source of truth for the numbers; the
 * enforcement module re-uses them.
 */
export const API_READ_LIMIT: RateLimitConfig = {
    maxAttempts: 120,
    windowMs: 60 * 1000,
};

/**
 * API key creation: 5 per hour per (tenant, creator user).
 *
 * Threat model: post-compromise lateral movement. A user with a
 * stolen session could mint persistent API keys; tight limits slow
 * that chain and leave a denser audit trail. Legitimate churn (a
 * user rotating a handful of keys) is comfortably under 5/hr.
 */
export const API_KEY_CREATE_LIMIT: RateLimitConfig = {
    maxAttempts: 5,
    windowMs: 60 * 60 * 1000,
    lockoutMs: 60 * 60 * 1000,
};

/**
 * The public API's containment bucket at the edge (sub-phase 5.2a, owner
 * decision 650): 600 requests a minute per address for every key-bearing
 * `/api/v1/` request, before the key is checked. Keyed by the address alone,
 * never by the presented key, which is the thing an attacker varies; a hosted
 * caller's shared egress is why it is five times the read tier.
 */
export const API_KEY_IP_LIMIT: RateLimitConfig = {
    maxAttempts: 600,
    windowMs: 60 * 1000,
};

/**
 * A verified API key's budgets (decision 650; H5's "rate limits keyed on the
 * verified API key"): 120 reads and 60 writes a minute per key, every method
 * charged, through `enforceApiKeyRateLimit` keyed on the key's row id.
 */
export const API_KEY_READ_LIMIT: RateLimitConfig = {
    maxAttempts: 120,
    windowMs: 60 * 1000,
};

export const API_KEY_WRITE_LIMIT: RateLimitConfig = {
    maxAttempts: 60,
    windowMs: 60 * 1000,
};

/** Every key of one workspace together: 1,200 requests a minute (decision 650). */
export const API_KEY_WORKSPACE_LIMIT: RateLimitConfig = {
    maxAttempts: 1200,
    windowMs: 60 * 1000,
};

/**
 * Passwordless / magic-link email dispatch: 5 per hour per IP.
 *
 * Threat model: email bomb abuse (attacker pointing the "send link"
 * endpoint at a victim email). This preset is explicitly IP-only
 * even when the endpoint receives a target email — the rate applies
 * to senders, not recipients.
 */
export const EMAIL_DISPATCH_LIMIT: RateLimitConfig = {
    maxAttempts: 5,
    windowMs: 60 * 60 * 1000,
};

/**
 * Platform-admin tenant creation: 5 per hour per calling IP.
 *
 * Threat model: a leaked PLATFORM_ADMIN_API_KEY being used to spin up
 * many tenants in rapid succession. 5/hour is comfortable for
 * orchestrator-driven batch provisioning while throttling an attacker
 * who obtained the key. Keyed by IP (the platform key itself is a
 * single shared secret, so per-key bucketing would add no isolation).
 */
export const TENANT_CREATE_LIMIT: RateLimitConfig = {
    maxAttempts: 5,
    windowMs: 60 * 60 * 1000,
    lockoutMs: 60 * 60 * 1000,
};

/**
 * Tenant invite creation: 20 per hour per tenant.
 *
 * Threat model: a compromised ADMIN account flooding the TenantInvite
 * table (storage abuse) or sending phishing invites at scale. 20/hr is
 * comfortable for legitimate batch onboarding while creating a tight
 * audit trail for abuse. Keyed by (tenant, IP) so a multi-browser
 * attacker with one session still burns the same budget.
 */
export const TENANT_INVITE_CREATE_LIMIT: RateLimitConfig = {
    maxAttempts: 20,
    windowMs: 60 * 60 * 1000,
};

/**
 * Invite preview / redemption: 10 per minute per IP.
 *
 * Threat model: token brute-force on the preview/redeem endpoints.
 * The 32-byte base64url token space is 2^256, so enumeration is
 * impossible in practice — this limit adds a defence-in-depth layer
 * and rate-stamps the audit trail so anomalous redemption patterns
 * are visible in logs. 10/min is comfortable for a user tabbing
 * between invite emails.
 */
export const INVITE_REDEEM_LIMIT: RateLimitConfig = {
    maxAttempts: 10,
    windowMs: 60 * 1000,
};

/**
 * A public intake form's submit (sub-phase 2.6b, owner decision 88): 5 per
 * minute and 30 per hour per IP and form, inside the handler
 * (`acceptPublicIntakeRequest`), beside the edge's read tier on the same
 * paths. A person sends one request at a time; a script spending a form's
 * daily cap from one address is refused long before it does.
 */
export const INTAKE_PUBLIC_SUBMIT_LIMIT: RateLimitConfig = {
    maxAttempts: 5,
    windowMs: 60 * 1000,
};
export const INTAKE_PUBLIC_SUBMIT_HOURLY_LIMIT: RateLimitConfig = {
    maxAttempts: 30,
    windowMs: 60 * 60 * 1000,
};

/**
 * The inbound email webhook (sub-phase 2.6c): 300 per minute per IP, an abuse
 * bound in front of the signature check. Resend delivers from a few
 * addresses, so the bound is generous; the per-address throttle that counts
 * real mail is in the database.
 */
export const INTAKE_EMAIL_WEBHOOK_LIMIT: RateLimitConfig = {
    maxAttempts: 300,
    windowMs: 60 * 1000,
};

/**
 * Slack's receivers (sub-phase 5.4a): 1,200 per minute per IP, a containment
 * bound in front of the signature check (`acceptSlackRequest`). Slack sends
 * every workspace's events, interactions and commands from shared
 * addresses, so the bound is wide; it only stops a flood of unsigned bodies.
 */
export const CHAT_SLACK_RECEIVER_LIMIT: RateLimitConfig = {
    maxAttempts: 1200,
    windowMs: 60 * 1000,
};

/**
 * A requester confirming their address (sub-phase 2.6b): 10 per minute per
 * IP. The token is 256 bits, so guessing is not the threat; the limit keeps
 * each attempt from being free.
 */
export const INTAKE_CONFIRM_LIMIT: RateLimitConfig = {
    maxAttempts: 10,
    windowMs: 60 * 1000,
};

/**
 * Starting an upload (4.4b, the tus creation `POST /uploads`): 60 an hour per
 * member. Each reserves bytes on the workspace's counter and opens a staged
 * file, so the start is the expensive step; the chunks that follow have
 * their own, looser budget ({@link UPLOAD_CHUNK_LIMIT}).
 */
export const UPLOAD_START_LIMIT: RateLimitConfig = {
    maxAttempts: 60,
    windowMs: 60 * 60 * 1000,
};

/**
 * An upload's chunks and resume probes (4.4b, tus `PATCH` and `HEAD`): 600 a
 * minute per member. A 100 MB file in 5 MB chunks is 20 requests, so several
 * files at once stay far inside it.
 */
export const UPLOAD_CHUNK_LIMIT: RateLimitConfig = {
    maxAttempts: 600,
    windowMs: 60 * 1000,
};

// ═══════════════════════════════════════════════════════════════════
// Progressive rate limit — Epic A.3 auth brute-force protection
// ═══════════════════════════════════════════════════════════════════
//
// The simple `RateLimitConfig` above is "N attempts per window,
// optional lockout" — a single threshold. Epic A.3 needs graduated
// *punishment*: each failed attempt past a threshold costs the
// attacker more wall-clock time, culminating in a hard lockout.
//
// The primitive is shared (not login-specific) so future flows
// (second-factor, recovery codes) can reuse it with their own policy.

export interface ProgressiveRateLimitTier {
    /** Apply this delay when cumulative failures >= this count. */
    atFailures: number;
    /** Milliseconds to delay the CURRENT attempt before verifying. */
    delayMs: number;
}

export interface ProgressiveRateLimitPolicy {
    /**
     * Tiers sorted ascending by `atFailures`. The highest-matching
     * tier's `delayMs` is applied; tiers do not sum. Failures below
     * the first tier's threshold incur no delay.
     */
    tiers: readonly ProgressiveRateLimitTier[];
    /** Failure count that flips the account into lockout. */
    lockoutAtFailures: number;
    /** Duration of the lockout once triggered. */
    lockoutMs: number;
    /**
     * Rolling window over which failures accumulate. A single entry
     * older than `windowMs` stops contributing to the count. Sized
     * generously — lockouts are meant to feel real, not rotate out.
     */
    windowMs: number;
}

/**
 * Epic A.3 login policy.
 *
 *   attempts 1-2  → no delay (typo allowance)
 *   attempts 3-4  → 5s delay (mild friction)
 *   attempts 5-9  → 30s delay (significant friction)
 *   attempt 10+   → 15 min lockout (attack territory)
 *
 * Failures are counted over a 1-hour window, so ten wrong passwords
 * spread over a day never lock anyone out. The lockout itself lasts
 * `lockoutMs` (15 minutes) from the last failure, NOT the rest of the
 * window: the first attempt after it ends finds the counter RESET to
 * zero (`evaluateProgressiveRateLimit`). So this policy alone admits
 * about 10 guesses per 15 minutes per identifier, roughly 40 an hour —
 * size brute-force exposure from that figure, not from 10/hour
 * (#5306). The per-email credential limiter
 * (`src/lib/auth/credential-rate-limit.ts`) bounds the same path too.
 */
export const LOGIN_PROGRESSIVE_POLICY: ProgressiveRateLimitPolicy = {
    tiers: [
        { atFailures: 3, delayMs: 5_000 },
        { atFailures: 5, delayMs: 30_000 },
    ],
    lockoutAtFailures: 10,
    lockoutMs: 15 * 60 * 1000,
    windowMs: 60 * 60 * 1000,
};

export interface ProgressiveRateLimitDecision {
    /**
     * `false` when the identifier is in lockout and no further
     * verify should be attempted. The caller returns 429/"too many
     * requests" to the client.
     */
    allowed: boolean;
    /**
     * Delay (ms) the caller SHOULD sleep before proceeding with the
     * expensive verify. `0` when under the first tier. The caller
     * is responsible for actually sleeping — this function returns
     * synchronously so it can be used inside timing-sensitive
     * branches (e.g. a dummyVerify needs to happen even on lockout).
     */
    delayMs: number;
    /**
     * Only populated when `allowed === false`. Seconds until the
     * lockout expires (always ≥ 1).
     */
    retryAfterSeconds: number;
    /** Failures currently counted against this identifier. */
    failureCount: number;
}

function pickDelayMs(
    count: number,
    tiers: readonly ProgressiveRateLimitTier[],
): number {
    let delay = 0;
    for (const tier of tiers) {
        if (count >= tier.atFailures) delay = tier.delayMs;
    }
    return delay;
}

/**
 * Evaluate the current state WITHOUT recording a new attempt. Call
 * this BEFORE verifying the password so the caller knows how long
 * to delay (and whether to short-circuit with a lockout response).
 *
 * Reuses the same sliding-window store the other rate-limit functions
 * in this file already use — one process-wide Map, swept on a caller's
 * turn (see the header).
 */
export function evaluateProgressiveRateLimit(
    key: string,
    policy: ProgressiveRateLimitPolicy,
): ProgressiveRateLimitDecision {
    const now = Date.now();
    sweepStale(now);
    const entry = entryFor(key, policy.windowMs);

    // Expire stale failures out of the count but keep the entry
    // stored; caller may be about to write a new failure.
    const windowStart = now - policy.windowMs;
    entry.timestamps = entry.timestamps.filter((t) => t > windowStart);
    store.set(key, entry);

    const failureCount = entry.timestamps.length;

    if (failureCount >= policy.lockoutAtFailures) {
        const lastFailure = entry.timestamps[entry.timestamps.length - 1];
        const lockoutEnd = lastFailure + policy.lockoutMs;
        if (now < lockoutEnd) {
            return {
                allowed: false,
                delayMs: 0,
                retryAfterSeconds: Math.max(
                    1,
                    Math.ceil((lockoutEnd - now) / 1000),
                ),
                failureCount,
            };
        }
        // Lockout expired — counter resets. The attempt proceeds
        // with zero delay; a legitimate user who came back after
        // the lockout should not immediately eat another 30s.
        entry.timestamps = [];
        store.set(key, entry);
        return {
            allowed: true,
            delayMs: 0,
            retryAfterSeconds: 0,
            failureCount: 0,
        };
    }

    return {
        allowed: true,
        delayMs: pickDelayMs(failureCount, policy.tiers),
        retryAfterSeconds: 0,
        failureCount,
    };
}

/**
 * Record a failure for this identifier. Call AFTER a verify has
 * returned `false`. Returns the post-increment decision so the
 * caller can surface the new lockout state to logging / audit.
 */
export function recordProgressiveFailure(
    key: string,
    policy: ProgressiveRateLimitPolicy,
): ProgressiveRateLimitDecision {
    const now = Date.now();
    sweepStale(now);
    const entry = entryFor(key, policy.windowMs);
    // Trim the window before writing so the count we return is
    // current.
    const windowStart = now - policy.windowMs;
    entry.timestamps = entry.timestamps.filter((t) => t > windowStart);
    entry.timestamps.push(now);
    store.set(key, entry);

    return evaluateProgressiveRateLimit(key, policy);
}

/**
 * Clear the failure list. Call after a SUCCESSFUL verify so a
 * legitimate user who typo'd a few times isn't still throttled on
 * the next login.
 */
export function resetProgressiveFailures(key: string): void {
    store.delete(key);
}
