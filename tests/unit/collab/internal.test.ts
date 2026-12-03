/**
 * The private port's signature (sub-phase 4.1b; owner decision 361): one
 * spelling, 30 seconds, the exact body; and the app's client answering 503
 * when the server cannot be reached.
 */
import { CollaborationRefusedError, CollaborationUnavailableError, INTERNAL_MAX_AGE_MS, PageChangeSchema, applyPageChange, signInternalRequest, verifyInternalRequest } from '@/lib/collab/internal';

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

    it('carries a save and a restore (4.1e), strictly', () => {
        const base = { tenantId: 't1', pageId: 'p1', actorUserId: 'u1' };
        expect(PageChangeSchema.safeParse({ ...base, change: { kind: 'saveVersion', name: 'Draft' } }).success).toBe(true);
        expect(PageChangeSchema.safeParse({ ...base, change: { kind: 'saveVersion', name: null } }).success).toBe(true);
        expect(PageChangeSchema.safeParse({ ...base, change: { kind: 'saveVersion', name: 'x'.repeat(121) } }).success).toBe(false);
        expect(PageChangeSchema.safeParse({ ...base, change: { kind: 'restoreVersion', versionId: 'v1' } }).success).toBe(true);
        expect(PageChangeSchema.safeParse({ ...base, change: { kind: 'restoreVersion', versionId: 'v1', contentJson: {} } }).success).toBe(false);
        expect(PageChangeSchema.safeParse({ ...base, change: { kind: 'restoreVersion', versionId: '../x' } }).success).toBe(false);
    });

    it("reads the server's answer, and its 404 and 400 as refusals that changed nothing", async () => {
        const change = { tenantId: 't1', pageId: 'p1', actorUserId: 'u1', change: { kind: 'restoreVersion' as const, versionId: 'v1' } };
        const saved = process.env.COLLAB_INTERNAL_URL;
        const answer = (status: number, text: string) => (async () => new Response(text, { status })) as unknown as typeof fetch;
        try {
            process.env.COLLAB_INTERNAL_URL = 'http://collab.internal:1235';
            await expect(applyPageChange(change, answer(200, '{"applied":true,"stored":true,"version":{"id":"v1","number":1},"beforeRestoreVersion":{"id":"v2","number":2}}'))).resolves.toEqual({
                applied: true,
                stored: true,
                version: { id: 'v1', number: 1 },
                beforeRestoreVersion: { id: 'v2', number: 2 },
            });
            await expect(applyPageChange(change, answer(404, ''))).rejects.toMatchObject({ refusal: 'not_found', status: 409 });
            await expect(applyPageChange(change, answer(400, ''))).rejects.toBeInstanceOf(CollaborationRefusedError);
            // An answer the schema does not know, or no JSON at all: unavailable, never trusted.
            await expect(applyPageChange(change, answer(200, '{"applied":true,"extra":1}'))).rejects.toMatchObject({ status: 503 });
            await expect(applyPageChange(change, answer(200, 'not json'))).rejects.toMatchObject({ status: 503 });
        } finally {
            if (saved === undefined) delete process.env.COLLAB_INTERNAL_URL;
            else process.env.COLLAB_INTERNAL_URL = saved;
        }
    });
});
