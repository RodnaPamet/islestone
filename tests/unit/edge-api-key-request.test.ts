/* eslint-disable @typescript-eslint/no-explicit-any -- middleware test harness, as tests/unit/auth-flow/middleware-mfa-gate.test.ts */
/**
 * The edge and an API key (sub-phase 5.2a; owner decisions 641 and 650; ADR
 * 0004 item 15), through the real `middleware()` export:
 *
 *   - `/api/v1/` with `Bearer islk_<43>` passes to the handler, which
 *     verifies it; without a recognisable key it is a 401 at the edge, and no
 *     cookie stands in for one;
 *   - `/api/t/<slug>/…` with `Bearer islk_…` is a 401 whatever cookie rides
 *     beside it: the internal API is never a key's surface;
 *   - the OpenAPI document needs no key;
 *   - the edge's Bearer parse is the handler's (`extractBearerToken`), so the
 *     two never disagree about which token a header carries.
 */
import { NextRequest } from 'next/server';

jest.mock('next-auth/jwt', () => ({ getToken: jest.fn() }));

import middleware from '@/middleware';
import { getToken } from 'next-auth/jwt';

import { extractBearerToken, generateApiKey } from '@/lib/auth/api-key-auth';
import { carriesApiKey, matchPublicApiKeyRequest } from '@/lib/auth/guard';

const mockGetToken = getToken as jest.Mock;

const KEY = generateApiKey().plaintext;

function signedIn() {
    return { sub: 'user-1', userId: 'user-1', role: 'OWNER', tenantId: 'tenant-1', tenantSlug: 'acme', memberships: [{ slug: 'acme', role: 'OWNER', tenantId: 'tenant-1' }], orgMemberships: [] };
}

function req(pathname: string, headers: Record<string, string> = {}) {
    return new NextRequest(`http://localhost:3000${pathname}`, { method: 'GET', headers: new Headers(headers) });
}

/** NextResponse.next() carries this header; an answer the middleware wrote does not. */
const passedThrough = (res: Response) => res.headers.get('x-middleware-next') === '1';

beforeEach(() => {
    jest.clearAllMocks();
    mockGetToken.mockResolvedValue(signedIn());
});

describe('the public API at the edge', () => {
    it('passes a request with a key of the right shape to its handler', async () => {
        const res = await middleware(req('/api/v1/work-items', { authorization: `Bearer ${KEY}` }), {} as any);
        expect(passedThrough(res)).toBe(true);
    });

    it('answers 401 without a key, even for a signed-in browser', async () => {
        const res = await middleware(req('/api/v1/work-items', { cookie: 'next-auth.session-token=x' }), {} as any);
        expect(res.status).toBe(401);
        expect(mockGetToken).not.toHaveBeenCalled();
    });

    it('answers 401 for a token that is not an API key\'s shape', async () => {
        for (const authorization of ['Bearer islk_short', `Bearer ${KEY}x`, `Basic ${KEY}`, `Bearer  ${KEY}`, KEY]) {
            const res = await middleware(req('/api/v1/projects', { authorization }), {} as any);
            expect({ authorization, status: res.status }).toEqual({ authorization, status: 401 });
        }
    });

    it('serves the OpenAPI document with no key', async () => {
        const res = await middleware(req('/api/v1/openapi.json'), {} as any);
        expect(res.status).not.toBe(401);
    });

    it('does not open a neighbouring prefix', () => {
        expect(matchPublicApiKeyRequest('/api/v10/work-items', `Bearer ${KEY}`)).toBeNull();
        expect(matchPublicApiKeyRequest('/api/v1x', `Bearer ${KEY}`)).toBeNull();
        expect(matchPublicApiKeyRequest('/api/v1/work-items', `Bearer ${KEY}`)).toBe('apikey-ip');
    });
});

describe('an API key on the internal API', () => {
    it('is a 401 on /api/t/<slug>, with or without a session cookie beside it', async () => {
        const variants: Record<string, string>[] = [{ authorization: `Bearer ${KEY}` }, { authorization: `Bearer ${KEY}`, cookie: 'next-auth.session-token=x' }];
        for (const headers of variants) {
            const res = await middleware(req('/api/t/acme/work-items', headers), {} as any);
            expect(res.status).toBe(401);
        }
    });

    it('leaves a signed-in request with no key to the session gate', async () => {
        const res = await middleware(req('/api/t/acme/work-items'), {} as any);
        expect(res.status).not.toBe(401);
    });
});

describe('the edge parses a Bearer header as the handler does', () => {
    it.each([
        [`Bearer ${KEY}`],
        [`bearer ${KEY}`],
        [`BEARER ${KEY}`],
        [`Bearer  ${KEY}`],
        [`Bearer ${KEY} extra`],
        [`Token ${KEY}`],
        [''],
        ['Bearer'],
    ])('%j', (header) => {
        const handlerToken = extractBearerToken(header);
        const isKey = handlerToken !== null && /^islk_[A-Za-z0-9_-]{43}$/.test(handlerToken);
        expect(matchPublicApiKeyRequest('/api/v1/work-items', header) !== null).toBe(isKey);
        expect(carriesApiKey(header)).toBe(handlerToken !== null && handlerToken.startsWith('islk_'));
    });
});
