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
 * Rewritten from inflect-compliance's `tryApiKeyAuth`
 * (`src/app-layer/context.ts`; PROVENANCE.md): no cookie path, no slug check
 * (the workspace is the key's), no agent gate; the scope check, the per-key
 * limits and the stamp added.
 */
import type { NextRequest, NextResponse } from 'next/server';

import type { RequestContext } from '@/app-layer/types';
import { jsonResponse } from '@/lib/api-response';
import { appendAuditEntryOrQueue } from '@/lib/audit';
import { extractBearerToken, verifyApiKey, type ApiKeyIdentity } from '@/lib/auth/api-key-auth';
import { SCOPE_PERMISSIONS, type ApiKeyScope } from '@/lib/api-keys/scopes';
import { withApiErrorHandling } from '@/lib/errors/api';
import { forbidden, unauthorized } from '@/lib/errors/types';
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
}

type V1Handler<P> = (req: NextRequest, args: V1HandlerArgs<P>) => Promise<unknown>;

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

/**
 * Wrap a v1 route handler: the key, the limits and the scope, then the
 * handler. A handler returns its body (answered as JSON, never cached) or a
 * `Response` it built itself.
 */
export function withApiKey<P extends Record<string, string> = Record<string, never>>(scope: V1Scope, handler: V1Handler<P>) {
    return withApiErrorHandling<{ params: Promise<P> }>(
        async (req: NextRequest, routeCtx: { params: Promise<P> }) => {
            const auth = await authenticateApiKey(req, scope);
            if (!('key' in auth)) return auth;
            const params = (await routeCtx?.params) ?? ({} as P);
            const body = await handler(req, { params, key: auth.key, ctx: auth.ctx });
            if (body instanceof Response) return body;
            return jsonResponse(body, { headers: { 'Cache-Control': 'no-store' } });
        },
        // The mutation tier keys on the address; v1's budgets are the verified key's (decision 650).
        { rateLimit: false },
    );
}
