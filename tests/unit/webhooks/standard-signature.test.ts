/**
 * Standard Webhooks signing (sub-phase 5.2c): the published example, several
 * secrets at once ("Replace secret"), and a signature that verifies in one
 * spelling only (issue #216's rule).
 */
import { createHmac } from 'node:crypto';

import { STANDARD_WEBHOOK_HEADERS, buildDeliveryHeaders, computeDeliveryId } from '@/app-layer/events/webhook-headers';
import { svixSignature } from '@/lib/intake/email/svix';
import { generateSigningSecret, headerCarriesSignature, signatureHeader, standardSignature, SIGNING_SECRET_PREFIX } from '@/lib/webhooks/standard-signature';

// The Standard Webhooks / Svix published example.
const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'; // pragma: allowlist secret — the specification's published test vector
const ID = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
const TS = '1614265330';
const BODY = '{"test": 2432232314}';
const EXPECTED = 'g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=';

describe('Standard Webhooks signatures', () => {
    it('signs the published example to its published value', () => {
        expect(standardSignature(SECRET, ID, TS, BODY)).toBe(EXPECTED);
    });

    it('is the HMAC-SHA256 of id.timestamp.body under the base64-decoded key', () => {
        const key = Buffer.from(SECRET.slice(SIGNING_SECRET_PREFIX.length), 'base64');
        expect(standardSignature(SECRET, ID, TS, BODY)).toBe(createHmac('sha256', key).update(`${ID}.${TS}.${BODY}`).digest('base64'));
    });

    it('is the one implementation the intake webhook verifies with', () => {
        expect(svixSignature(SECRET, ID, TS, BODY)).toBe(standardSignature(SECRET, ID, TS, BODY));
    });

    it('signs with every secret given, the current one first, space-separated', () => {
        const other = generateSigningSecret();
        const header = signatureHeader([SECRET, other], ID, TS, BODY);
        expect(header).toBe(`v1,${EXPECTED} v1,${standardSignature(other, ID, TS, BODY)}`);
        expect(headerCarriesSignature(header, EXPECTED)).toBe(true);
        expect(headerCarriesSignature(header, standardSignature(other, ID, TS, BODY))).toBe(true);
    });

    it('verifies a signature in its one spelling only', () => {
        const header = `v1,${EXPECTED}`;
        expect(headerCarriesSignature(header, EXPECTED)).toBe(true);
        // Appended characters, a dropped pad, another case, another version: all refused.
        expect(headerCarriesSignature(`v1,${EXPECTED}A`, EXPECTED)).toBe(false);
        expect(headerCarriesSignature(`v1,${EXPECTED.replace(/=$/, '')}`, EXPECTED)).toBe(false);
        expect(headerCarriesSignature(`v1,${EXPECTED.toLowerCase()}`, EXPECTED)).toBe(false);
        expect(headerCarriesSignature(`v2,${EXPECTED}`, EXPECTED)).toBe(false);
        expect(headerCarriesSignature('', EXPECTED)).toBe(false);
    });

    it('makes a fresh whsec_ secret of 32 random bytes each time', () => {
        const a = generateSigningSecret();
        const b = generateSigningSecret();
        expect(a).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
        expect(Buffer.from(a.slice(SIGNING_SECRET_PREFIX.length), 'base64')).toHaveLength(32);
        expect(a).not.toBe(b);
    });
});

describe('delivery ids and headers', () => {
    it('derives one id from the workspace, the webhook and the event, the same every time', () => {
        const a = computeDeliveryId({ tenantId: 't1', webhookId: 'w1', eventKey: 'WORK_ITEM_CREATED:i1' });
        expect(a).toMatch(/^whd_[0-9a-f]{32}$/);
        expect(computeDeliveryId({ tenantId: 't1', webhookId: 'w1', eventKey: 'WORK_ITEM_CREATED:i1' })).toBe(a);
        expect(computeDeliveryId({ tenantId: 't1', webhookId: 'w2', eventKey: 'WORK_ITEM_CREATED:i1' })).not.toBe(a);
        expect(computeDeliveryId({ tenantId: 't2', webhookId: 'w1', eventKey: 'WORK_ITEM_CREATED:i1' })).not.toBe(a);
        expect(computeDeliveryId({ tenantId: 't1', webhookId: 'w1', eventKey: 'WORK_ITEM_CREATED:i2' })).not.toBe(a);
    });

    it('carries the three Standard Webhooks headers, a JSON type and the user agent', () => {
        const h = buildDeliveryHeaders({ deliveryId: 'whd_x', timestamp: TS, signature: `v1,${EXPECTED}` });
        expect(h[STANDARD_WEBHOOK_HEADERS.ID]).toBe('whd_x');
        expect(h[STANDARD_WEBHOOK_HEADERS.TIMESTAMP]).toBe(TS);
        expect(h[STANDARD_WEBHOOK_HEADERS.SIGNATURE]).toBe(`v1,${EXPECTED}`);
        expect(h['Content-Type']).toBe('application/json');
        expect(h['User-Agent']).toMatch(/^Islestone-Webhooks\//);
    });
});
