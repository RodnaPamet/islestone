/**
 * The canvas editor's tracking request is counted when its CSP report
 * arrives (sub-phase 4.2a; decision 383; `docs/canvas.md`, "The tracking
 * request"): `connect-src` refuses tldraw's
 * `GET https://cdn.tldraw.com/<version>/watermarks/watermark-track.svg`, the
 * browser reports it to the sink, and the sink counts it apart from every
 * other violation, with the directive's name and no URI as attributes.
 */
const recordCspViolation = jest.fn();
jest.mock('@/lib/observability/metrics', () => ({ recordCspViolation: (...a: unknown[]) => recordCspViolation(...a) }));

import { _resetForTesting, blockedKind, storeViolation, type CspViolation } from '@/lib/security/csp-violations';

const TRACK = 'https://cdn.tldraw.com/3.15.6/watermarks/watermark-track.svg';

function violation(over: Partial<CspViolation>): CspViolation {
    return {
        documentUri: 'https://islestone.cloud/t/acme/pages/p1',
        violatedDirective: 'connect-src',
        blockedUri: TRACK,
        disposition: 'enforce',
        createdAt: new Date().toISOString(),
        ...over,
    } as CspViolation;
}

beforeEach(() => {
    _resetForTesting();
    recordCspViolation.mockReset();
});

describe('blockedKind', () => {
    it('names the tracking request at any tldraw version', () => {
        expect(blockedKind(TRACK)).toBe('tldraw_tracking');
        expect(blockedKind('https://cdn.tldraw.com/3.16.0/watermarks/watermark-track.svg')).toBe('tldraw_tracking');
    });

    it('names nothing else, including look-alikes', () => {
        for (const uri of [
            'https://cdn.tldraw.com/3.15.6/icons/icon/0_merged.svg',
            'https://cdn.tldraw.com.evil.test/3.15.6/watermarks/watermark-track.svg',
            'http://cdn.tldraw.com/3.15.6/watermarks/watermark-track.svg',
            'https://example.com/watermarks/watermark-track.svg',
            'inline',
            '',
        ]) {
            expect({ uri, kind: blockedKind(uri) }).toEqual({ uri, kind: 'other' });
        }
    });
});

describe('storeViolation counts each report', () => {
    it('counts the tracking request apart, by directive name', () => {
        storeViolation(violation({}));
        storeViolation(violation({ blockedUri: 'https://example.com/x', violatedDirective: "connect-src 'self' blob:" }));
        expect(recordCspViolation.mock.calls).toEqual([
            [{ directive: 'connect-src', blocked: 'tldraw_tracking' }],
            [{ directive: 'connect-src', blocked: 'other' }],
        ]);
    });
});
