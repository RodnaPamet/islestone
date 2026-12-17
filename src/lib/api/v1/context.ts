/**
 * The public API's door (sub-phase 5.2a; docs/porting/maps/5.2.md, "The
 * public API" and "API keys"; owner decisions 641, 645, 647 and 650; ADR
 * 0020). Every handler under `src/app/api/v1/` is `withApiKey(<scope>, …)`,
 * the scope written literally (the map's rule 4); `V1_ROUTES` names the same
 * scope and a guard holds the two equal.
 *
 * In order, before the handler runs:
 *
 *   1. **The key alone.** `Authorization: Bearer islk_…`, verified by
 *      `verifyApiKey` (its hash, its workspace, its person's membership read
 *      again). No cookie is read and none is a fallback (ADR 0004 item 15).
 *      An unusable key is a 401 with no audit row (an unknown key names no
 *      workspace) and the metric `api.key_refusals` by reason.
 *   2. **The limits** (decision 650): per key 120 reads or 60 writes a
 *      minute, per workspace 1,200 a minute across its keys; a 429 carries
 *      `Retry-After`. The address bucket ran at the edge already.
 *   3. **The scope**: a key that does not hold the route's scope is a 403
 *      audited `AUTHZ_DENIED` with `apiKeyId`; then the scope's permission
 *      keys are asked of the key's intersected set (`assertPermission`), so a
 *      person who lost a permission is refused the same way.
 *
 * The handler then calls the usecase a person's route calls, with the key's
 * context: the person's id, `actorType: 'API_KEY'`, `apiKeyId`, the
 * intersected permission set and the key's projects.
 *
 * Writes (sub-phase 5.2b; owner decision 643; the map's rule 8):
 *
 *   4. **The body** of a write is read once, capped at `V1_BODY_MAX_BYTES`
 *      (413 above), UTF-8 and JSON or empty, and handed to the handler, which
 *      parses it with the route's request schema.
 *   5. **`Idempotency-Key`** on a POST: the value is claimed for the key
 *      before the handler runs (`beginIdempotentRequest`); a value already
 *      answered for the same method, path and body replays that answer, a
 *      different request is 422, one in flight 409. A success is kept; an
 *      error releases the value. Other methods ignore the header.
 *   6. **Versions travel**: an answer whose body carries a top-level
 *      `version` is sent with `ETag: "<version>"`; a write names the version
 *      it edited in `If-Match`, read by the handler with the internal rule
 *      (`expectedVersionFrom`).
 *
 * Rewritten from inflect-compliance's `tryApiKeyAuth`
 * (`src/app-layer/context.ts`; PROVENANCE.md): no cookie path, no slug check
 * (the workspace is the key's), no agent gate; the scope check, the per-key
 * limits and the stamp added.
 */
import { NextResponse, type NextRequest } from 'next/server';

import type { RequestContext } from '@/app-layer/types';
import {
    beginIdempotentRequest,
    finishIdempotentRequest,
    hashIdempotentRequest,
    parseIdempotencyKey,
    releaseIdempotentRequest,
} from '@/app-layer/usecases/api-idempotency';
import { jsonResponse } from '@/lib/api-response';
import { appendAuditEntryOrQueue } from '@/lib/audit';
import { extractBearerToken, verifyApiKey, type ApiKeyIdentity } from '@/lib/auth/api-key-auth';
import { SCOPE_PERMISSIONS, type ApiKeyScope } from '@/lib/api-keys/scopes';
import { withApiErrorHandling } from '@/lib/errors/api';
import { badRequest, forbidden, unauthorized } from '@/lib/errors/types';
import { readCappedBody } from '@/lib/intake/public/capped-body';
import { logger } from '@/lib/observability/logger';
import { recordApiKeyRefusal } from '@/lib/observability/metrics';
import { mergeRequestContext } from '@/lib/observability/context';
import { assertPermission } from '@/lib/security/assert-permission';
import {
    API_KEY_READ_LIMIT,
    API_KEY_WORKSPACE_LIMIT,
    API_KEY_WRITE_LIMIT,
    enforceApiKeyRateLimit,
    enforceApiKeyWorkspaceRateLimit,
    isRateLimitBypassed,
} from '@/lib/security/rate-limit-middleware';

/** A route's scope: one of the closed list, or `any` (the workspace route: every live key). */
export type V1Scope = ApiKeyScope | 'any';

export const SCOPE_REQUIRED = 'SCOPE_REQUIRED' as const;

export interface V1HandlerArgs<P> {
    params: P;
    key: ApiKeyIdentity;
    ctx: RequestContext;
    /** A write's JSON body, parsed (`undefined` when it was empty); a read has none. */
    body: unknown;
}

/** An answer with a status other than 200 (a create's 201). */
export class V1Answer {
    constructor(
        readonly body: unknown,
        readonly status: number = 200,
    ) {}
}

/** A create's answer. */
export function created(body: unknown): V1Answer {
    return new V1Answer(body, 201);
}

type V1Handler<P> = (req: NextRequest, args: V1HandlerArgs<P>) => Promise<unknown>;

/** A write's body, at most (a description of 100,000 characters as a document fits). */
export const V1_BODY_MAX_BYTES = 1_000_000;

/** The header a replayed answer carries. */
export const IDEMPOTENT_REPLAYED_HEADER = 'Idempotent-Replayed';

const READ_METHODS = new Set(['GET', 'HEAD']);

/** The one message every unusable key gets: never which check failed. */
const KEY_REFUSED = 'The API key is missing, not valid, expired or revoked.';

async function refuseScope(ctx: RequestContext, scope: ApiKeyScope, req: NextRequest): Promise<never> {
    await appendAuditEntryOrQueue({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        actorType: 'API_KEY',
        entity: 'TenantApiKey',
        entityId: ctx.apiKeyId ?? 'unknown',
        action: 'AUTHZ_DENIED',
        details: `API key scope ${scope} required for ${req.method} ${req.nextUrl.pathname}`,
        detailsJson: {
            category: 'access',
            event: 'authz_denied',
            reason: SCOPE_REQUIRED,
            scope,
            apiKeyId: ctx.apiKeyId ?? null,
            method: req.method,
            path: req.nextUrl.pathname,
        },
        requestId: ctx.requestId,
        metadataJson: { role: ctx.role, apiKeyId: ctx.apiKeyId ?? null },
    });
    throw forbidden(`This API key does not have the ${scope} scope.`, { reason: SCOPE_REQUIRED, scope });
}

/** Steps 1 to 3 above; the verified key and its context, or a thrown refusal (or a 429 response). */
export async function authenticateApiKey(req: NextRequest, scope: V1Scope): Promise<{ key: ApiKeyIdentity; ctx: RequestContext } | NextResponse> {
    const token = extractBearerToken(req.headers.get('authorization'));
    if (!token) {
        recordApiKeyRefusal('missing');
        throw unauthorized(KEY_REFUSED);
    }
    const requestId = req.headers.get('x-request-id') ?? crypto.randomUUID();
    const result = await verifyApiKey(token, requestId);
    if (!result.valid) {
        recordApiKeyRefusal(result.reason);
        throw unauthorized(KEY_REFUSED);
    }
    const { key, ctx } = result;
    mergeRequestContext({ tenantId: ctx.tenantId, userId: ctx.userId });

    if (!isRateLimitBypassed()) {
        const write = req.method !== 'GET' && req.method !== 'HEAD';
        const perKey = enforceApiKeyRateLimit({
            scope: write ? 'api-key-write' : 'api-key-read',
            apiKeyId: key.id,
            config: write ? API_KEY_WRITE_LIMIT : API_KEY_READ_LIMIT,
        });
        if (perKey.response) return perKey.response;
        const perWorkspace = enforceApiKeyWorkspaceRateLimit(key.tenantId, API_KEY_WORKSPACE_LIMIT);
        if (perWorkspace.response) return perWorkspace.response;
    }

    if (scope !== 'any') {
        if (!key.scopes.includes(scope)) await refuseScope(ctx, scope, req);
        await assertPermission(ctx, SCOPE_PERMISSIONS[scope], { method: req.method, path: req.nextUrl.pathname });
    }
    return { key, ctx };
}

/** `ETag: "<version>"` for an answer whose body carries a top-level integer `version` (the map's rule 8). */
export function etagOf(body: unknown): string | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const version = (body as { version?: unknown }).version;
    return typeof version === 'number' && Number.isInteger(version) ? `"${version}"` : null;
}

function answerHeaders(body: unknown, extra?: Record<string, string>): Record<string, string> {
    const etag = etagOf(body);
    return { 'Cache-Control': 'no-store', ...(etag ? { ETag: etag } : {}), ...extra };
}

/** A write's body: empty, or JSON. Read once, capped. */
async function readWriteBody(req: NextRequest): Promise<{ raw: string; body: unknown }> {
    const raw = await readCappedBody(req, V1_BODY_MAX_BYTES);
    if (raw.trim() === '') return { raw, body: undefined };
    try {
        return { raw, body: JSON.parse(raw) as unknown };
    } catch {
        throw badRequest('The request body must be JSON.');
    }
}

function toAnswer(result: unknown): V1Answer | Response {
    if (result instanceof Response) return result;
    if (result instanceof V1Answer) return result;
    return new V1Answer(result);
}

/** Free a value whose request failed; a failure here never hides the request's own error. */
async function release(ctx: RequestContext, id: string): Promise<void> {
    try {
        await releaseIdempotentRequest(ctx, id);
    } catch (err) {
        logger.warn('api.idempotency_release_failed', { component: 'api-v1', apiKeyId: ctx.apiKeyId, error: err instanceof Error ? err.message : String(err) });
    }
}

/**
 * Wrap a v1 route handler: the key, the limits and the scope, then (for a
 * write) the body and `Idempotency-Key`, then the handler. A handler returns
 * its body (answered as JSON with 200, never cached), a `V1Answer` with its
 * status, or a `Response` it built itself.
 */
export function withApiKey<P extends Record<string, string> = Record<string, never>>(scope: V1Scope, handler: V1Handler<P>) {
    return withApiErrorHandling<{ params: Promise<P> }>(
        async (req: NextRequest, routeCtx: { params: Promise<P> }) => {
            const auth = await authenticateApiKey(req, scope);
            if (!('key' in auth)) return auth;
            const params = (await routeCtx?.params) ?? ({} as P);
            const write = !READ_METHODS.has(req.method);
            const { raw, body } = write ? await readWriteBody(req) : { raw: '', body: undefined };
            const run = async () => toAnswer(await handler(req, { params, key: auth.key, ctx: auth.ctx, body }));
            const respond = (answer: V1Answer | Response) =>
                answer instanceof Response ? answer : jsonResponse(answer.body, { status: answer.status, headers: answerHeaders(answer.body) });

            const header = req.method === 'POST' ? req.headers.get('idempotency-key') : null;
            if (header === null) return respond(await run());

            const start = await beginIdempotentRequest(auth.ctx, {
                idempotencyKey: parseIdempotencyKey(header),
                requestHash: hashIdempotentRequest(req.method, `${req.nextUrl.pathname}${req.nextUrl.search}`, raw),
            });
            if (start.kind === 'replay') {
                const stored = JSON.parse(start.body) as unknown;
                return new NextResponse(start.body, {
                    status: start.httpStatus,
                    headers: { 'Content-Type': 'application/json', ...answerHeaders(stored, { [IDEMPOTENT_REPLAYED_HEADER]: 'true' }) },
                });
            }
            let answer: V1Answer | Response;
            try {
                answer = await run();
            } catch (err) {
                await release(auth.ctx, start.id);
                throw err;
            }
            if (answer instanceof Response || answer.status < 200 || answer.status > 299) {
                await release(auth.ctx, start.id);
                return respond(answer);
            }
            try {
                await finishIdempotentRequest(auth.ctx, start.id, { httpStatus: answer.status, body: JSON.stringify(answer.body ?? null) });
            } catch (err) {
                // The work has committed: answer it. The value stays in flight
                // (409 to a repeat) until it expires, never free for a second write.
                logger.warn('api.idempotency_finish_failed', { component: 'api-v1', apiKeyId: auth.ctx.apiKeyId, error: err instanceof Error ? err.message : String(err) });
            }
            return respond(answer);
        },
        // The mutation tier keys on the address; v1's budgets are the verified key's (decision 650).
        { rateLimit: false },
    );
}
