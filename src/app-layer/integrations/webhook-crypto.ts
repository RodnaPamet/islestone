/**
 * Integration Webhook — HMAC signing
 *
 * HMAC-SHA256 of a payload, hex or base64, for the audit stream's
 * signature.
 *
 * The two verifiers inflect-compliance carried here (`verifyHmacSha256`,
 * `verifyGitHubSignature`) were deleted in 5.2c (issue #216): nothing called
 * them, and they compared decoded bytes, so a valid signature spelled another
 * way (an appended character, upper case, an odd trailing digit) verified too.
 * A verifier compares the signature as text in its one spelling, as
 * `src/lib/webhooks/standard-signature.ts` (`headerCarriesSignature`) does;
 * sub-phase 5.3 writes the inbound ones that way. The provider signature-header
 * table and `extractSignature` are not here either: 5.3 brings them back with
 * the inbound webhook processor.
 *
 * @module integrations/webhook-crypto
 */
import crypto from 'crypto';

/**
 * Compute HMAC-SHA256 signature of a payload.
 */
export function computeHmacSha256(
    payload: string,
    secret: string,
    encoding: 'hex' | 'base64' = 'hex'
): string {
    return crypto
        .createHmac('sha256', secret)
        .update(payload, 'utf8')
        .digest(encoding);
}
