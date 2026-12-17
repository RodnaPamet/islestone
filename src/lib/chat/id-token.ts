/**
 * ID token verification for linking a chat account (sub-phase 5.4a; owner
 * decisions 699 and 704; the map's rule 20).
 *
 * A member links their own Slack account by signing in with Slack (OpenID
 * Connect). The ID token Slack's token endpoint answers is verified here,
 * and only here, before anything of it is believed:
 *
 *   - the signature, by a key the issuer publishes at its fixed key-set URL,
 *     with an algorithm from `ID_TOKEN_SIGNING_ALGORITHMS` (asymmetric only:
 *     never `none`, never an HMAC);
 *   - `iss` exactly the issuer named by the caller;
 *   - `aud` contains the client id, and `azp`, when present, is it;
 *   - `exp` has not passed and `iat` and `sub` are present, with
 *     `ID_TOKEN_CLOCK_TOLERANCE_SECONDS` of skew;
 *   - `nonce` is the one the sealed state carried.
 *
 * The key set is fetched through `safeFetch` (`[customFetch]`): https only,
 * every resolved address public, pinned, no redirect. The issuer and key-set
 * URL are fixed by the caller (Slack's), not discovered, so no discovery
 * document is read (the map's manifest: "drop discovery").
 *
 * Copied from inflect-compliance `src/lib/security/oidc-client.ts` L223–377
 * at 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) with edits: the
 * issuer, key-set URL and audience passed by the caller rather than read from
 * a discovery document; the verified payload returned for the caller's own
 * claim schema instead of inflect's SSO claims; `import type` for the
 * type-only imports. Server-only.
 */
import { createRemoteJWKSet, customFetch, errors as joseErrors, jwtVerify } from 'jose';
import type { JWTPayload } from 'jose';

import { safeFetch } from '@/app-layer/automation/webhook-safety';

/**
 * The algorithms an ID token may be signed with: asymmetric ones only.
 * Never `none`, and never an HMAC (`HS*`): a secret the provider and this app
 * share is not a key that only the provider holds.
 */
export const ID_TOKEN_SIGNING_ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'] as const;

/** Clock skew tolerated between this server and the provider, in seconds. */
export const ID_TOKEN_CLOCK_TOLERANCE_SECONDS = 60;

/**
 * Why an ID token was refused. The callback logs it and shows the person one
 * generic message: which check failed is for the operator, not for whoever
 * is holding the token.
 */
export type IdTokenRefusal = 'malformed' | 'signature' | 'keys_unavailable' | 'issuer' | 'audience' | 'expired' | 'nonce' | 'claims';

export class IdTokenRefusedError extends Error {
    constructor(
        readonly reason: IdTokenRefusal,
        detail: string,
    ) {
        super(`ID token refused (${reason}): ${detail}`);
        this.name = 'IdTokenRefusedError';
    }
}

/**
 * One key set per key-set URL. `createRemoteJWKSet` caches the keys it
 * fetched and fetches again when a token names a key it does not hold, at
 * most every 30 seconds: how a provider's key rotation is picked up. It
 * fetches through `safeFetch`, so a refusal there reads as `keys_unavailable`.
 */
const signingKeysCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function signingKeysFor(jwksUri: string): ReturnType<typeof createRemoteJWKSet> {
    let keys = signingKeysCache.get(jwksUri);
    if (!keys) {
        keys = createRemoteJWKSet(new URL(jwksUri), {
            timeoutDuration: 10_000,
            [customFetch]: (url, init) => safeFetch(url, init),
        });
        signingKeysCache.set(jwksUri, keys);
    }
    return keys;
}

function refusalOf(err: unknown): IdTokenRefusal {
    if (err instanceof joseErrors.JWTExpired) return 'expired';
    if (err instanceof joseErrors.JWTClaimValidationFailed) {
        if (err.claim === 'iss') return 'issuer';
        if (err.claim === 'aud') return 'audience';
        if (err.claim === 'nbf') return 'expired';
        return 'claims';
    }
    if (
        err instanceof joseErrors.JWSSignatureVerificationFailed ||
        err instanceof joseErrors.JWKSNoMatchingKey ||
        err instanceof joseErrors.JWKSMultipleMatchingKeys ||
        err instanceof joseErrors.JOSEAlgNotAllowed ||
        err instanceof joseErrors.JOSENotSupported
    ) {
        return 'signature';
    }
    if (err instanceof joseErrors.JWSInvalid || err instanceof joseErrors.JWTInvalid) return 'malformed';
    // Anything else happened while fetching the key set: a timeout, a non-200
    // answer, a body that is not a key set, a network error.
    return 'keys_unavailable';
}

export interface IdTokenExpectation {
    /** Exactly the `iss` the token must carry. */
    issuer: string;
    /** The provider's fixed key-set URL (https). */
    jwksUri: string;
    /** The client id the token must be issued to. */
    clientId: string;
    /** The nonce the sealed state carried. */
    nonce: string;
}

/**
 * Verify an ID token and return its verified payload. Throws
 * `IdTokenRefusedError`; never returns claims it did not verify. The caller
 * reads only the claims it needs, through its own strict schema.
 */
export async function verifyIdToken(idToken: string, expected: IdTokenExpectation): Promise<JWTPayload> {
    let payload: JWTPayload;
    try {
        ({ payload } = await jwtVerify(idToken, signingKeysFor(expected.jwksUri), {
            algorithms: [...ID_TOKEN_SIGNING_ALGORITHMS],
            issuer: expected.issuer,
            audience: expected.clientId,
            requiredClaims: ['exp', 'iat', 'sub'],
            clockTolerance: ID_TOKEN_CLOCK_TOLERANCE_SECONDS,
        }));
    } catch (err) {
        throw new IdTokenRefusedError(refusalOf(err), err instanceof Error ? err.message : String(err));
    }

    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    const azp = payload.azp;
    if (azp !== undefined ? azp !== expected.clientId : audiences.length > 1) {
        throw new IdTokenRefusedError('audience', 'the token was issued to another client (azp)');
    }

    if (typeof payload.nonce !== 'string' || payload.nonce !== expected.nonce) {
        throw new IdTokenRefusedError('nonce', 'the nonce is not the one this sign-in sent');
    }
    return payload;
}

/** @internal — exposed for testing only */
export function _clearSigningKeysCache(): void {
    signingKeysCache.clear();
}
