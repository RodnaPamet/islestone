/**
 * Webhook crypto — HMAC-SHA256 signing.
 *
 * Copied from inflect-compliance `tests/integration/webhook.test.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e. It needs no database, so it is a
 * unit test here. The signature-header extraction cases return with
 * `extractSignature` in sub-phase 5.3; the verification cases went with the
 * verifiers in 5.2c (issue #216: nothing called them, and they accepted more
 * than one spelling of a signature).
 */
import { computeHmacSha256 } from '@/app-layer/integrations/webhook-crypto';

describe('Webhook Crypto', () => {
    const secret = 'test-webhook-secret-12345'; // pragma: allowlist secret — test-only HMAC key
    const payload = '{"action":"completed","check_suite":{"id":123}}';

    // ── HMAC-SHA256 ──

    describe('computeHmacSha256', () => {
        it('computes hex-encoded HMAC', () => {
            const sig = computeHmacSha256(payload, secret, 'hex');
            expect(sig).toMatch(/^[a-f0-9]{64}$/);
        });

        it('computes base64-encoded HMAC', () => {
            const sig = computeHmacSha256(payload, secret, 'base64');
            expect(sig).toMatch(/^[A-Za-z0-9+/]+=*$/);
        });

        it('is deterministic for same input', () => {
            const sig1 = computeHmacSha256(payload, secret);
            const sig2 = computeHmacSha256(payload, secret);
            expect(sig1).toBe(sig2);
        });

        it('differs for different payloads', () => {
            const sig1 = computeHmacSha256('payload-a', secret);
            const sig2 = computeHmacSha256('payload-b', secret);
            expect(sig1).not.toBe(sig2);
        });

        it('differs for different secrets', () => {
            const sig1 = computeHmacSha256(payload, 'secret-a');
            const sig2 = computeHmacSha256(payload, 'secret-b');
            expect(sig1).not.toBe(sig2);
        });
    });
});
