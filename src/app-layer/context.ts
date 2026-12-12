import { randomUUID } from 'crypto';
import type { NextRequest } from 'next/server';

import { getSessionOrThrow } from '@/lib/auth/session';
import { assertWorkspaceMfaSatisfied } from '@/lib/auth/workspace-mfa-gate';
import { badRequest, notFound, unauthorized } from '@/lib/errors/types';
import { mergeRequestContext } from '@/lib/observability/context';
import { logger } from '@/lib/observability/logger';
import { getOrgPermissions } from '@/lib/permissions';
import prisma from '@/lib/prisma';
import { resolveTenantContext } from '@/lib/tenant-context';

import type { OrgContext, RequestContext } from './types';

/**
 * Request-context builders for route handlers.
 *
 * The session comes from NextAuth through `getSessionOrThrow`
 * (`src/lib/auth/session.ts`, sub-phase 1.4). Sub-phase 1.4 restored the
 * workspace MFA check in BOTH this file and the page-side twin
 * (`src/lib/server/tenant-context.server.ts`). The other gates
 * inflect-compliance runs here wait for their sub-phases, and land in both
 * files together: the SSO session scope, the Entra gate and "Enforce SSO"
 * (8.3). API keys (5.2a) never reach these builders: an API key calls the
 * public API (`/api/v1/`, `src/lib/api/v1/context.ts`), and a request to the
 * internal API that carries one is a 401 here as at the edge (decision 641;
 * ADR 0004 item 15: a Bearer key never falls back to the cookie).
 */

/**
 * Generates or extracts a request ID.
 * Future enhancement: Read from headers (x-request-id).
 */
function getRequestId(req?: NextRequest): string {
    if (req?.headers.has('x-request-id')) {
        return req.headers.get('x-request-id')!;
    }
    return randomUUID();
}

/**
 * Builds a RequestContext for tenant-level operations.
 * Requires tenantSlug from the route params.
 *
 * Refusals: 401 with no session, 404 for an unknown or soft-deleted
 * workspace, 403 for a non-member and for a DEACTIVATED or REMOVED member
 * (all from `resolveTenantContext`).
 */
export async function getTenantCtx(
    params: { tenantSlug: string },
    req?: NextRequest
): Promise<RequestContext> {
    // Decision 641: the internal API refuses an API key, whatever cookie rides
    // beside it (the edge refuses it first; this holds a caller the edge did
    // not see, such as a test calling the handler).
    const auth = req?.headers.get('authorization') ?? null;
    if (auth && /^bearer\s+islk_/i.test(auth.trim())) {
        throw unauthorized('An API key calls the public API at /api/v1/, not this one.');
    }
    const session = await getSessionOrThrow();
    const requestId = getRequestId(req);

    // This checks membership and resolves the tenant UUID & role
    const ctx = await resolveTenantContext(params, session.userId);
    // A workspace that still wants this session's MFA code. The edge holds the
    // ones in the session's capped membership claim; one past the cap is asked
    // here. The MFA challenge and enrolment APIs stay reachable.
    await assertWorkspaceMfaSatisfied(session, ctx.tenant.id, ctx.tenant.slug, req);

    // Enrich the observability context with tenant and user info
    // so that logs/traces emitted downstream automatically include them.
    mergeRequestContext({ tenantId: ctx.tenant.id, userId: session.userId });

    return {
        requestId,
        userId: session.userId,
        tenantId: ctx.tenant.id,
        tenantSlug: ctx.tenant.slug,
        role: ctx.role,
        membershipRole: ctx.membership.role,
        permissions: ctx.permissions,
        appPermissions: ctx.appPermissions,
    };
}

// ─── Organization context ───────────────────────────────────────────

/**
 * Builds an `OrgContext` for organization-scoped routes
 * (`/api/org/[orgSlug]/*`).
 *
 * ## Anti-enumeration policy
 *
 * Both "this org slug doesn't exist" AND "you're authenticated but
 * not a member of this org" collapse to the SAME externally-visible
 * response: `notFound` with a generic message that does NOT echo
 * the slug. A non-member can therefore never enumerate which org
 * slugs exist by probing the API and watching for 403 vs 404.
 *
 * Mirrors `getOrgServerContext` (the page-side resolver) — same
 * collapse, same generic message — so the page tree and the API
 * tree expose identical signal to an attacker.
 *
 * Internal observability is preserved via a structured `org-ctx`
 * log line (level=warn) that distinguishes the two states with a
 * `reason` field (`org_not_found` vs `not_a_member`). Operators
 * reading the application logs see the real cause; external callers
 * only see 404.
 *
 * ## Resolution order
 *   1. Authenticate the user via the existing session helper. NOT API
 *      key — org-scoped routes are organization administration;
 *      machine-to-machine API keys are tenant-scoped and
 *      have no place at the org layer.
 *   2. Look up the Organization row by slug.
 *   3. Look up the OrgMembership for (org, user).
 *   4. Pre-derive `permissions` via `getOrgPermissions(role)` so
 *      callers can read flags directly without an extra helper call.
 *
 * Steps 2 and 3 both throw the same `notFound` on failure. Internal
 * `logger.warn('org-ctx.access_denied', { reason })` distinguishes
 * the cause for operator diagnostics.
 *
 * Side effect: enriches the observability AsyncLocalStorage so logs
 * and traces emitted downstream automatically include `userId`.
 *
 * Failure shape (externally visible):
 *   - `unauthorized` (401) — no session
 *   - `badRequest`   (400) — missing/empty slug (caller-side bug, not
 *                            an enumeration vector — the slug is in
 *                            the URL path, so an empty value here
 *                            means the route never matched)
 *   - `notFound`     (404) — org slug doesn't exist OR user has no
 *                            membership; collapsed for anti-enumeration
 */
export async function getOrgCtx(
    params: { orgSlug: string },
    req?: NextRequest,
): Promise<OrgContext> {
    const session = await getSessionOrThrow();
    const requestId = getRequestId(req);

    const orgSlug = (params.orgSlug ?? '').trim();
    if (!orgSlug) {
        throw badRequest('Missing organization slug');
    }

    // Generic external message — same string for both "no such org"
    // and "not a member". The internal log line below carries the
    // real reason for ops diagnostics.
    const externalNotFound = () =>
        notFound('Organization not found or access not permitted');

    const org = await prisma.organization.findUnique({
        where: { slug: orgSlug },
        select: { id: true, slug: true },
    });
    if (!org) {
        logger.warn('org-ctx.access_denied', {
            component: 'org-ctx',
            reason: 'org_not_found',
            orgSlug,
            userId: session.userId,
            requestId,
        });
        throw externalNotFound();
    }

    const membership = await prisma.orgMembership.findUnique({
        where: {
            organizationId_userId: {
                organizationId: org.id,
                userId: session.userId,
            },
        },
        select: { role: true },
    });
    if (!membership) {
        logger.warn('org-ctx.access_denied', {
            component: 'org-ctx',
            reason: 'not_a_member',
            orgSlug,
            organizationId: org.id,
            userId: session.userId,
            requestId,
        });
        throw externalNotFound();
    }

    mergeRequestContext({ userId: session.userId });

    return {
        requestId,
        userId: session.userId,
        organizationId: org.id,
        orgSlug: org.slug,
        orgRole: membership.role,
        permissions: getOrgPermissions(membership.role),
    };
}
