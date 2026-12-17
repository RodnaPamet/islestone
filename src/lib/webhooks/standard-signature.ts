/**
 * Standard Webhooks signatures (https://www.standardwebhooks.com/), the one
 * construction Islestone signs outbound deliveries with (sub-phase 5.2c,
 * owner decision 655) and verifies inbound Resend deliveries by (2.6c,
 * `src/lib/intake/email/svix.ts`, which Svix signs the same way):
 *
 *   signed  = `${webhook-id}.${webhook-timestamp}.${body}`
 *   key     = base64-decode(secret without its `whsec_` prefix)
 *   value   = base64(HMAC-SHA256(key, signed))
 *   header  `webhook-signature`: a space-separated list of `v1,<value>`; a
 *           receiver accepts any one that matches (several are sent while a
 *           secret is being replaced: decision 655's 24 hours)
 *
 * Verification compares the base64 TEXT, in constant time, never decoded
 * bytes: Node's base64 decoder skips characters outside the alphabet, so a
 * decoded comparison accepts a signature with a character inserted (found by
 * Hardening H2f's fuzzing). One spelling verifies.
 *
 * Server-only (`node:crypto`). Moved here from `svix.ts` (the map's manifest:
 * "Move `svixSignature` and the timing-safe compare; add the multi-signature
 * header"); written fresh for Islestone, no Svix library.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** The prefix of a Standard Webhooks signing secret. */
export const SIGNING_SECRET_PREFIX = 'whsec_';
/** The bytes of a new signing secret (Standard Webhooks allows 24 to 64). */
export const SIGNING_SECRET_BYTES = 32;

/** A new signing secret: `whsec_` and the base64 of 32 random bytes. */
export function generateSigningSecret(): string {
    return `${SIGNING_SECRET_PREFIX}${randomBytes(SIGNING_SECRET_BYTES).toString('base64')}`;
}

/** The base64 HMAC-SHA256 of `id.timestamp.body` under the secret (its `whsec_` prefix dropped). */
export function standardSignature(secret: string, id: string, timestamp: string, body: string): string {
    const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
    return createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
}

/**
 * The `webhook-signature` header for one delivery: `v1,<value>` for each
 * secret, space-separated, the current secret first.
 */
export function signatureHeader(secrets: readonly string[], id: string, timestamp: string, body: string): string {
    if (secrets.length === 0) throw new Error('signatureHeader: no secret');
    return secrets.map((s) => `v1,${standardSignature(s, id, timestamp, body)}`).join(' ');
}

/** Does any `v1,<value>` entry of a signature header match the expected value, text for text? */
export function headerCarriesSignature(header: string, expected: string): boolean {
    const want = Buffer.from(expected, 'utf8');
    for (const entry of header.split(' ')) {
        const [version, value] = entry.split(',', 2);
        if (version !== 'v1' || !value) continue;
        const given = Buffer.from(value, 'utf8');
        if (given.length === want.length && timingSafeEqual(given, want)) return true;
    }
    return false;
}
