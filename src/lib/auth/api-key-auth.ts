/**
 * API key authentication (sub-phase 5.2a; docs/porting/maps/5.2.md, "API
 * keys"; ADR 0004 item 15; ADR 0020).
 *
 * Rewritten from inflect-compliance `src/lib/auth/api-key-auth.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1, PROVENANCE.md): the key
 * shape and its hash, the Bearer parsing, and the verification's refusal order
 * (missing, revoked, expired, workspace deleted). What changed: the prefix is
 * `islk_` and 43 base64url characters (32 random bytes); the scope table is
 * `src/lib/api-keys/scopes.ts` (a closed list, no wildcard, decision 647); a
 * key acts for the member who made it, so its permission set is the
 * intersection of the member's own set, read again on every request, and its
 * scopes (decision 645), and a member who is not ACTIVE refuses it; its
 * projects narrow the member's visibility (decision 648); its expiry may be
 * NULL (decision 649); the last use is stamped at most once a minute and no
 * address is kept (rule 12). inflect's agent narrowing, `resolveApiKeyById`
 * and `resolveApiKeyForJob` are not ported (6.2, 6.3).
 *
 * A key is read by its hash before any workspace is known, in one statement
 * under `runWithoutRls({ reason: 'api-key-verify' })` (this file is that
 * reason's only site). Everything the request does after runs in its
 * workspace's context, as the key's member.
 *
 * SECURITY: the plaintext is returned once at creation and never stored; only
 * its SHA-256 is. A key has 256 bits of entropy, so a fast hash is right (a
 * password needs a slow one). Never log a key, a truncated key or its hash.
 */
import crypto from 'node:crypto';

import type { RequestContext } from '@/app-layer/types';
import { ApiKeyRepository, type ApiKeyVerificationRow } from '@/app-layer/repositories/ApiKeyRepository';
import { coarseFlagsForKey, permissionsForKey } from '@/lib/api-keys/scopes';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { logger } from '@/lib/observability/logger';
import { effectiveRoleOfMembership, permissionsForMembership } from '@/lib/permissions';

/** Every API key starts with this, so one is recognisable anywhere (`.secret-patterns`). */
export const API_KEY_PREFIX = 'islk_';

/** The random part: 32 bytes, base64url without padding, 43 characters. */
const KEY_RANDOM_BYTES = 32;

/** The whole key's shape. */
export const API_KEY_PATTERN = /^islk_[A-Za-z0-9_-]{43}$/;

/** The characters kept for display: `islk_` and 7 more. */
export const API_KEY_PREFIX_DISPLAY_LENGTH = 12;

/** A new key: the plaintext (shown once), its hash and its display prefix. */
export function generateApiKey(): { plaintext: string; keyHash: string; keyPrefix: string } {
    const plaintext = `${API_KEY_PREFIX}${crypto.randomBytes(KEY_RANDOM_BYTES).toString('base64url')}`;
    return { plaintext, keyHash: hashApiKey(plaintext), keyPrefix: plaintext.slice(0, API_KEY_PREFIX_DISPLAY_LENGTH) };
}

/** The hex SHA-256 of the whole key: what is stored and looked up. */
export function hashApiKey(plaintext: string): string {
    return crypto.createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

/**
 * The token of an `Authorization: Bearer <token>` header: exactly two
 * space-separated parts, the first case-insensitively "bearer". The edge's
 * `matchPublicApiKeyRequest` mirrors this parse (`tests/unit/edge-api-key-request.test.ts`).
 */
export function extractBearerToken(authHeader: string | null | undefined): string | null {
    if (!authHeader) return null;
    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0]!.toLowerCase() !== 'bearer') return null;
    return parts[1]!;
}

/** Does a bearer token claim to be an API key (its prefix)? */
export function isApiKeyToken(token: string): boolean {
    return token.startsWith(API_KEY_PREFIX);
}

/** Why a presented key is not usable: each a 401, never audited (an unknown key names no workspace). */
export type ApiKeyRefusal = 'invalid_format' | 'not_found' | 'revoked' | 'expired' | 'workspace_deleted' | 'member_inactive';

export interface ApiKeyIdentity {
    id: string;
    tenantId: string;
    tenantSlug: string;
    userId: string;
    scopes: string[];
    /** The projects it is limited to, or null when it is not limited. */
    projectIds: string[] | null;
    expiresAt: Date | null;
}

export type ApiKeyVerifyResult = { valid: true; key: ApiKeyIdentity; ctx: RequestContext } | { valid: false; reason: ApiKeyRefusal };

/**
 * The request context a verified key acts with (decision 645): the member's
 * id, `actorType: 'API_KEY'`, the key's id; the permission set the member's
 * own set intersected with the key's scopes; the coarse flags from that set
 * (rule 13); the member's visibility narrowed by the key's projects.
 */
export function contextForKey(row: ApiKeyVerificationRow, requestId: string): RequestContext {
    const membership = {
        role: row.membershipRole!,
        customRole: row.customRoleBase ? { baseRole: row.customRoleBase, grantsJson: row.customRoleGrants } : null,
    };
    const appPermissions = permissionsForKey(permissionsForMembership(membership), row.scopes);
    return {
        requestId,
        userId: row.userId,
        actorType: 'API_KEY',
        tenantId: row.tenantId,
        tenantSlug: row.tenantSlug,
        role: effectiveRoleOfMembership(membership),
        membershipRole: row.membershipRole!,
        permissions: coarseFlagsForKey(appPermissions),
        appPermissions,
        apiKeyId: row.id,
        ...(row.limitedToProjects ? { apiKeyProjectIds: [...row.projectIds] } : {}),
    };
}

/** The refusal a verification row earns, in inflect's order plus the member's standing; null when usable. */
export function refusalOf(row: ApiKeyVerificationRow | null, now: Date): ApiKeyRefusal | null {
    if (!row) return 'not_found';
    if (row.revokedAt) return 'revoked';
    if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return 'expired';
    if (row.tenantDeletedAt) return 'workspace_deleted';
    // Decision 645: a deactivated member's keys are refused; a removed one's
    // are revoked with the membership, and a row with no membership (a removal
    // that predates its revocation) is refused all the same.
    if (row.membershipStatus !== 'ACTIVE' || !row.membershipRole) return 'member_inactive';
    return null;
}

/**
 * Verify a presented key. One statement reads it; a usable key's last use is
 * stamped (at most once a minute, a failure never refusing the request).
 */
export async function verifyApiKey(token: string, requestId: string, now: Date = new Date()): Promise<ApiKeyVerifyResult> {
    if (!API_KEY_PATTERN.test(token)) return { valid: false, reason: 'invalid_format' };
    const keyHash = hashApiKey(token);
    return runWithoutRls({ reason: 'api-key-verify' }, async (db) => {
        const row = await ApiKeyRepository.findForVerification(db, keyHash);
        const refusal = refusalOf(row, now);
        if (refusal || !row) return { valid: false, reason: refusal ?? 'not_found' };
        if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() >= 60_000) {
            try {
                await ApiKeyRepository.stampUsed(db, row.tenantId, row.id, now);
            } catch (err) {
                logger.warn('api-key.stamp_failed', { component: 'api-key-auth', apiKeyId: row.id, error: err instanceof Error ? err.message : String(err) });
            }
        }
        return {
            valid: true,
            key: {
                id: row.id,
                tenantId: row.tenantId,
                tenantSlug: row.tenantSlug,
                userId: row.userId,
                scopes: [...row.scopes],
                projectIds: row.limitedToProjects ? [...row.projectIds] : null,
                expiresAt: row.expiresAt,
            },
            ctx: contextForKey(row, requestId),
        };
    });
}
