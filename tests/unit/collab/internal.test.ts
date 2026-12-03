/**
 * The private port's signature (sub-phase 4.1b; owner decision 361): one
 * spelling, 30 seconds, the exact body; and the app's client answering 503
 * when the server cannot be reached.
 */
import { CollaborationUnavailableError, INTERNAL_MAX_AGE_MS, applyPageChange, signInternalRequest, verifyInternalRequest } from '@/lib/collab/internal';

const NOW = 1_800_000_000_000;
const body = '{"tenantId":"t1","pageId":"p1","actorUserId":"u1","change":{"kind":"replace","contentJson":{"type":"doc"}}}';

describe('the private port', () => {
    it('verifies its own signature over the exact body, fresh', () => {
        const h = signInternalRequest(body, NOW);
        const ts = h['x-islestone-collab-timestamp'];
        const sig = h['x-islestone-collab-signature'];
        expect(verifyInternalRequest(body, ts, sig, NOW + 1_000)).toBe(true);
        expect(verifyInternalRequest(`${body} `, ts, sig, NOW)).toBe(false);
        expect(verifyInternalRequest(body, ts, sig, NOW + INTERNAL_MAX_AGE_MS + 1)).toBe(false);
        expect(verifyInternalRequest(body, String(NOW + 1), sig, NOW)).toBe(false);
        expect(verifyInternalRequest(body, ts, `${sig}A`, NOW)).toBe(false);
        expect(verifyInternalRequest(body, `0${ts}`, sig, NOW)).toBe(false);
        expect(verifyInternalRequest(body, undefined, sig, NOW)).toBe(false);
    });

    it('answers 503 when the collaboration server is unset, unreachable or refuses', async () => {
        const change = { tenantId: 't1', pageId: 'p1', actorUserId: 'u1', change: { kind: 'replace' as const, contentJson: { type: 'doc' } } };
        const saved = process.env.COLLAB_INTERNAL_URL;
        try {
            delete process.env.COLLAB_INTERNAL_URL;
            await expect(applyPageChange(change)).rejects.toBeInstanceOf(CollaborationUnavailableError);
            process.env.COLLAB_INTERNAL_URL = 'http://collab.internal:1235';
            await expect(applyPageChange(change, (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch)).rejects.toMatchObject({ status: 503 });
            await expect(applyPageChange(change, (async () => new Response('', { status: 403 })) as unknown as typeof fetch)).rejects.toMatchObject({ status: 503 });
            const seen: string[] = [];
            await applyPageChange(change, (async (url: URL, init: RequestInit) => {
                seen.push(String(url), String((init.headers as Record<string, string>)['x-islestone-collab-signature']).length.toString());
                return new Response('{"applied":true}', { status: 200 });
            }) as unknown as typeof fetch);
            expect(seen).toEqual(['http://collab.internal:1235/internal/pages/p1/apply', '43']);
        } finally {
            if (saved === undefined) delete process.env.COLLAB_INTERNAL_URL;
            else process.env.COLLAB_INTERNAL_URL = saved;
        }
    });
});
