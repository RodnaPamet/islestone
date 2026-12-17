# API rate limiting

Islestone has **three rate-limit tiers**, each scoped to a different
traffic class. They share no budget: a script that exhausts the read tier
can still sign in, and a credential spray does not spend legitimate users'
read budget.

Copied and edited from inflect-compliance's `docs/rate-limiting.md`
(`PROVENANCE.md`). The anonymous edge surfaces, API-key callers and the
MCP endpoint sections are left out: Islestone has none of those surfaces
yet (API keys arrive in 5.2, MCP in 6.2; see the note at the end).

## Tiers

| Tier | Preset | Budget | Applied at | Key shape |
|------|--------|--------|------------|-----------|
| **Auth** | tiered (10/30/60 per min) | 10/min for sign-in, callback, sign-out and SSO entry points; 30/min for session probes; 60/min for `/csrf`, `/providers` and the rest of `/api/auth/` | Edge middleware | `(IP, ua-hash)` |
| **Mutation** | `API_MUTATION_LIMIT` | 60 per minute | Node route handlers via `withApiErrorHandling` | `<scope>:ip:<ip>:<actor>`; `actor` is `anon` unless the route passes a `getUserId` resolver, which no route does yet |
| **Read** | `API_READ_LIMIT` | 120 per minute | Edge middleware | `(IP, userId, tenantSlug)` |

The numbers are sized for interactive use: a person filling in forms or
paging through lists stays well below every threshold.

Some routes take a stricter preset on the mutation tier through
`withApiErrorHandling(handler, { rateLimit: { config, scope } })`:
`LOGIN_LIMIT`, `MFA_VERIFY_LIMIT`, `MFA_ENROLL_VERIFY_LIMIT`,
`EMAIL_DISPATCH_LIMIT` and `TENANT_CREATE_LIMIT`, all in
`src/lib/security/rate-limit.ts`. A credentials sign-in also runs the
progressive lockout (`LOGIN_PROGRESSIVE_POLICY`), which is a separate
mechanism with its own tests.

## Where each tier lives

| Tier | Source of truth (preset) | Enforcement module | Storage |
|------|--------------------------|--------------------|---------|
| Auth | `src/lib/rate-limit/authRateLimit.ts` | same file, called from `src/middleware.ts` for `/api/auth/**` | Upstash, or memory |
| Mutation | `src/lib/security/rate-limit.ts` (`API_MUTATION_LIMIT`) | `src/lib/security/rate-limit-middleware.ts` (`enforceRateLimit`), called by `withApiErrorHandling` in `src/lib/errors/api.ts` | in-process Map (Node runtime) |
| Read | `src/lib/security/rate-limit.ts` (`API_READ_LIMIT`) | `src/lib/rate-limit/apiReadRateLimit.ts`, called from `src/middleware.ts` | Upstash, or memory |

The edge tiers run in the middleware, on the Edge runtime, which cannot
import the Node-only `withApiErrorHandling` wrapper; that is why they have
their own modules.

## Storage: `RATE_LIMIT_MODE`

The two edge tiers store their counters in Upstash Redis when
`RATE_LIMIT_MODE` is `upstash` (the default) and in a per-process Map when
it is `memory`. A per-process Map is per container: behind more than one
instance, each instance keeps its own count, so the effective budget is
the preset times the number of instances.

**A production start with `RATE_LIMIT_MODE=upstash` and no Upstash
credentials is refused** (issue #17). The Upstash client is built with an
empty URL rather than refused, every call to it then fails, and every
limiter fails open on an Upstash error: a production deployment that forgot
`UPSTASH_REDIS_REST_URL` or `UPSTASH_REDIS_REST_TOKEN` let every request
through the sign-in throttle and the edge tiers. Two checks now refuse it:

1. the `RATE_LIMIT_MODE` schema in `src/env.ts`, which names the missing
   variable when the env module loads (`NODE_ENV=production`, not
   `NEXT_TEST_MODE=1`);
2. `checkProductionRateLimitStore` in
   `src/lib/security/startup-rate-limit-check.ts`, run from
   `src/instrumentation-node.ts`, for a process started with
   `SKIP_ENV_VALIDATION=1`.

A deployment that means to run on memory says so with
`RATE_LIMIT_MODE=memory`. The Playwright server does, with
`NEXT_TEST_MODE=1`.

## Read-tier scope

The read tier matches **only**:

- **GET requests.** POST, PUT, PATCH and DELETE on the same paths go
  through `API_MUTATION_LIMIT` instead.
- **Paths under `/api/t/`**, the tenant-scoped API. The auth routes
  (`/api/auth/*`) have their own tier, and the organization and account
  routes are not throttled at the edge.

It runs **after** the JWT is verified and the tenant-access gate has
passed, so an unauthorised request gets the cheaper 401 or 403 first
(`tests/guards/api-read-rate-limit.test.ts` holds the order).

The two calendar OAuth callbacks (roadmap 3.3b,
`/api/integrations/calendar/callback` and `/admin-callback`) are signed-in
GETs outside `/api/t/`, because each provider returns to one fixed URI; the
middleware meters them at the read tier's budget under their own key
(`calendarcallback`, by IP and user), after the JWT is verified. Each is also
bound to a single-use state (`docs/calendar-sync.md`).

### Exclusions

These paths are **never** read-throttled:

| Path | Reason |
|------|--------|
| `/api/health` | Health probe: operators keep monitoring access during an attack. |
| `/api/livez` | Liveness probe. |
| `/api/readyz` | Readiness probe. |
| `/api/docs` | Not a route today; listing it means a future docs surface ships unthrottled. |

One path outside `/api/t/` is read-throttled at the same tier: GET and HEAD
on the CSP report sink (`/api/security/csp-report`, `/api/csp-report`,
sub-phase 1.6), keyed by IP alone and checked before the public-path
allowlist, because the GET is guarded only by the platform operator's key.
The sink's POST keeps its own per-IP limiter inside the handler
(`docs/security-perimeter.md`, "CSP violation reports").

The match is prefix-with-slash (`path === excluded ||
path.startsWith(excluded + '/')`), so `/api/health` matches and
`/api/healthcheck` does not. `tests/unit/api-read-rate-limit.test.ts`
holds that case.

## Bucketing

The read tier keys on **`(IP, userId, tenantSlug)`**:

- **Per workspace:** the same person in workspaces A and B has two
  budgets, so a runaway tab in A does not starve B.
- **Per person within a workspace:** ten members each get their own
  120/min.

The auth tier keys on `(IP, ua-hash)` because it runs before
authentication, with no user to key on.

## 429 response shape

An exhausted read tier answers:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 47
X-RateLimit-Limit: 120
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1714328400000

{
  "error": {
    "code": "RATE_LIMITED",
    "scope": "api-read",
    "message": "Too many read requests. Retry after 47 seconds.",
    "retryAfterSeconds": 47
  }
}
```

The mutation tier answers the same shape with `scope: "api-mutation"` (or
the route's own scope) and also carries `x-request-id`. The auth tier
answers `{ "error": "RATE_LIMITED", "retryAfterSeconds": n }` with
`Retry-After` and the `X-RateLimit-*` headers.

No body contains the IP, the user id or the workspace slug; they are
logged on the server only, and the log line leaves the IP and user out
too.

## Bypass gates (development and test)

| Env var | Effect |
|---------|--------|
| `RATE_LIMIT_ENABLED=0` | Disables every tier. Never set in production. |
| `AUTH_TEST_MODE=1` | Set by the Playwright server. Skips all three tiers. |
| `NEXT_TEST_MODE=1` | Skips the read and mutation tiers (not the auth tier). |

Under Jest (`NODE_ENV=test`) the mutation tier is also off unless a test
sets `RATE_LIMIT_ENABLED=1`, which the rate-limit suites do. Production
cannot disable rate limiting without an explicit `RATE_LIMIT_ENABLED=0`.

## Tuning

1. Find the preset in `src/lib/security/rate-limit.ts` (mutation and read
   tiers) or the tier table in `src/lib/rate-limit/authRateLimit.ts`.
2. Change `maxAttempts` and/or `windowMs`, with a comment justifying the
   values. Each preset carries a threat-model note; keep that pattern.
3. Re-run `tests/unit/api-read-rate-limit.test.ts`,
   `tests/guards/api-read-rate-limit.test.ts`, the `tests/unit/rate-limit-*`
   suites and `tests/unit/auth-flow/auth-ratelimit.test.ts`.

`tests/guards/api-read-rate-limit.test.ts` asserts that `API_READ_LIMIT`
has a 60-second window: a longer one silently weakens the gate.

## Operational signals

Every blocked request logs at `warn` through the edge logger:

```
{ "level": "warn", "component": "rate-limit", "scope": "api-read",
  "tenantSlug": "acme", "msg": "API read rate limit exceeded" }
```

The auth tier logs under the same `component: 'rate-limit'`. An Upstash
error fails open (the request goes through) and logs at `error`: a Redis
outage must not take the API down. The mutation tier records
`rate_limit.scope` on the request span.

## Adding a new tier

1. Add the preset to `src/lib/security/rate-limit.ts` with a threat-model
   note.
2. Re-export it from `src/lib/security/rate-limit-middleware.ts`.
3. At the edge, add a module under `src/lib/rate-limit/` mirroring
   `apiReadRateLimit.ts`; in route handlers, pass the preset to
   `withApiErrorHandling`.
4. Wire it in after the auth gates.
5. Document it here and add a structural guard beside
   `tests/guards/api-read-rate-limit.test.ts`.

## Anonymous intake surfaces (2.6b)

Public intake forms (`docs/intake.md`, "Public forms (2.6b)") are reached
with no session, so nothing can be keyed on a user:

| Where | Key | Budget |
|---|---|---|
| Edge, every method of `/f/<publicId>` and `POST /api/intake/forms/<publicId>` | `intakeform:<publicId>` with the IP (an id without a public id's shape shares `intakeform:invalid`) | `API_READ_LIMIT`, 120 per minute |
| Edge, `/f/confirm/<token>` and `POST /api/intake/confirm` | `intakeconfirm` with the IP | `API_READ_LIMIT`, 120 per minute |
| Handler, the submit (`acceptPublicIntakeRequest`) | `intake-public:<publicId>` and `intake-public-hour:<publicId>`, with the IP | `INTAKE_PUBLIC_SUBMIT_LIMIT` (5 per minute) and `INTAKE_PUBLIC_SUBMIT_HOURLY_LIMIT` (30 per hour) |
| Handler, the confirmation (`confirmRequesterAddress`) | `intake-confirm` with the IP | `INTAKE_CONFIRM_LIMIT` (10 per minute) |
| Database, the submit | the form, and the workspace's public requests, over the last 24 hours | the form's `dailyCap` (default 200) and 2,000 per workspace |

The edge keys come from `publicIntakeRateKey` (`src/lib/auth/guard.ts`) and
run before the allowlist returns, like the CSP report's GET. The two routes
turn the wrapper's default mutation tier off (`rateLimit: false`): their own
per-form keys replace it, and a shared anonymous IP bucket would let one
form's traffic spend another's. The daily caps are counted from
`IntakeRequest` rows, not by a limiter, because production's in-memory
counters (decision 50) forget on every deploy.

## Inbound email webhook (2.6c)

`POST /api/intake/email/resend` (`docs/intake.md`, "Inbound email (2.6c)")
is called by Resend, from a few addresses shared by every Resend customer,
so it is not metered at the edge: the read tier's 120 a minute per IP would
cut real deliveries at a busy minute. The handler meters it per IP
(`INTAKE_EMAIL_WEBHOOK_LIMIT`, 300 a minute, scope `intake-email-webhook`)
before reading the body, and the route turns the mutation tier off. Then the
signature check refuses anything Resend did not sign. The real abuse bounds
are counted in the database from `IntakeInboundEmail` rows: per intake
address 30 emails an hour and 300 a day, per sender per address 10 an hour;
past them a delivery is recorded and dropped, never fetched.

## API keys (5.2a)

API keys reach the public API, `/api/v1/`, with no session cookie, so they
cannot be keyed on a user (owner decision 650; ADR 0020;
[docs/api.md](api.md), "Limits"). Three buckets, in this order:

1. **The address, at the edge** (block 0g of `src/middleware.ts`). Before
   anything reads the database, `matchPublicApiKeyRequest` (`guard.ts`)
   recognises `Authorization: Bearer islk_<43>` by its shape alone and the
   address is metered at `API_KEY_IP_LIMIT`, 600 a minute, through the read
   tier's limiter (`checkApiReadRateLimit` with that config). A request with
   no key of the right shape is a 401 there and is not metered. The bucket is
   the address alone, never the key: the presented key is the thing an
   attacker varies. inflect-compliance's second edge bucket per key digest
   (`fnv1a32`) is not carried, because the verified key's budget below
   replaces it.
2. **The verified key, in the handler** (`withApiKey`,
   `src/lib/api/v1/context.ts`). After `verifyApiKey` has read the key,
   `enforceApiKeyRateLimit` charges it `API_KEY_READ_LIMIT` (120 a minute)
   for a GET or `API_KEY_WRITE_LIMIT` (60 a minute) for any other method,
   keyed on its id (`buildApiKeyRateLimitKey`).
3. **The workspace, in the handler.** `enforceApiKeyWorkspaceRateLimit`
   charges every key of one workspace together `API_KEY_WORKSPACE_LIMIT`,
   1,200 a minute.

Each 429 carries `Retry-After` and the `X-RateLimit-*` headers, and its body
names neither the key nor the workspace. The v1 routes turn the mutation
tier off (`withApiErrorHandling(…, { rateLimit: false })`): an address-keyed
bucket would make every program behind one egress address share a budget.
The handler's buckets are per process, as every tier is under
`RATE_LIMIT_MODE=memory` (decision 50: one app container); revisit when the
app runs in more than one. Making and replacing a key in Settings take
`API_KEY_CREATE_LIMIT` (5 an hour, scope `api-key-create`).

## Later callers

5.2b's writes are charged `API_KEY_WRITE_LIMIT` by the same handler with no
new bucket.
