/**
 * Slack's request signature, verified by hand over the raw body (sub-phase
 * 5.4a; the map's rule 3): the signing secret, the timestamp window, one
 * spelling, and a constant-time comparison. Fuzzed: no body, timestamp or
 * signature other than the one Slack would send passes.
 */
import * as fc from 'fast-check';

import { SLACK_TIMESTAMP_TOLERANCE_SECONDS, slackSignatureOf, verifySlackSignature } from '@/lib/chat/slack/signature';

import { assertFuzz } from '../../helpers/fuzz';

const SECRET = 'a'.repeat(32); // pragma: allowlist secret
const NOW = 1_800_000_000;

function signed(body: string, at = NOW) {
    return { secret: SECRET, timestamp: String(at), signature: slackSignatureOf(SECRET, at, body), rawBody: body, nowSeconds: NOW };
}

describe('verifySlackSignature', () => {
    it("accepts Slack's own signature of the exact body inside the window", () => {
        expect(verifySlackSignature(signed('token=x&team_id=T1'))).toEqual({ ok: true, timestamp: NOW });
        expect(verifySlackSignature(signed('{}', NOW - SLACK_TIMESTAMP_TOLERANCE_SECONDS))).toEqual({ ok: true, timestamp: NOW - SLACK_TIMESTAMP_TOLERANCE_SECONDS });
    });

    it('refuses with no secret configured, whatever the request carries', () => {
        expect(verifySlackSignature({ ...signed('{}'), secret: undefined })).toEqual({ ok: false, reason: 'NO_SECRET' });
        expect(verifySlackSignature({ ...signed('{}'), secret: '' })).toEqual({ ok: false, reason: 'NO_SECRET' });
    });

    it('refuses a missing, malformed or stale timestamp before it compares a signature', () => {
        expect(verifySlackSignature({ ...signed('{}'), timestamp: null })).toEqual({ ok: false, reason: 'TIMESTAMP_MISSING' });
        expect(verifySlackSignature({ ...signed('{}'), timestamp: '17e8' })).toEqual({ ok: false, reason: 'TIMESTAMP_MALFORMED' });
        expect(verifySlackSignature({ ...signed('{}'), timestamp: ' 1800000000' })).toEqual({ ok: false, reason: 'TIMESTAMP_MALFORMED' });
        expect(verifySlackSignature(signed('{}', NOW - SLACK_TIMESTAMP_TOLERANCE_SECONDS - 1))).toEqual({ ok: false, reason: 'TIMESTAMP_STALE' });
        expect(verifySlackSignature(signed('{}', NOW + SLACK_TIMESTAMP_TOLERANCE_SECONDS + 1))).toEqual({ ok: false, reason: 'TIMESTAMP_STALE' });
    });

    it('refuses a missing or malformed signature, and a signature in another spelling', () => {
        const ok = signed('{}');
        expect(verifySlackSignature({ ...ok, signature: null })).toEqual({ ok: false, reason: 'SIGNATURE_MISSING' });
        expect(verifySlackSignature({ ...ok, signature: 'v1=' + ok.signature.slice(3) })).toEqual({ ok: false, reason: 'SIGNATURE_MALFORMED' });
        expect(verifySlackSignature({ ...ok, signature: ok.signature.toUpperCase() })).toEqual({ ok: false, reason: 'SIGNATURE_MALFORMED' });
        expect(verifySlackSignature({ ...ok, signature: `${ok.signature} ` })).toEqual({ ok: false, reason: 'SIGNATURE_MALFORMED' });
    });

    it('refuses a signature over another body, another timestamp or another secret', () => {
        const ok = signed('payload=a');
        expect(verifySlackSignature({ ...ok, rawBody: 'payload=b' })).toEqual({ ok: false, reason: 'SIGNATURE_MISMATCH' });
        expect(verifySlackSignature({ ...ok, timestamp: String(NOW - 1) })).toEqual({ ok: false, reason: 'SIGNATURE_MISMATCH' });
        expect(verifySlackSignature({ ...ok, secret: 'b'.repeat(32) })).toEqual({ ok: false, reason: 'SIGNATURE_MISMATCH' });
    });

    it('accepts exactly the signed body: any other body, or any other signature, is refused (fuzzed)', () => {
        assertFuzz(
            fc.property(fc.string({ maxLength: 400 }), fc.string({ maxLength: 400 }), fc.integer({ min: -SLACK_TIMESTAMP_TOLERANCE_SECONDS, max: SLACK_TIMESTAMP_TOLERANCE_SECONDS }), (body, other, skew) => {
                const at = NOW + skew;
                const check = signed(body, at);
                expect(verifySlackSignature(check).ok).toBe(true);
                if (other !== body) expect(verifySlackSignature({ ...check, rawBody: other })).toEqual({ ok: false, reason: 'SIGNATURE_MISMATCH' });
            }),
        );
    });

    it('never throws on hostile header values (fuzzed)', () => {
        assertFuzz(
            fc.property(fc.option(fc.string({ maxLength: 120 }), { nil: null }), fc.option(fc.string({ maxLength: 120 }), { nil: null }), fc.string({ maxLength: 200 }), (timestamp, signature, body) => {
                const result = verifySlackSignature({ secret: SECRET, timestamp, signature, rawBody: body, nowSeconds: NOW });
                expect(result.ok).toBe(false);
            }),
        );
    });
});
