/**
 * `live.refetches` (sub-phase 4.3b; ADR 0005 §7): a read a change notice
 * caused is marked in the browser (`markLiveRefetch`, `apiGet` adds the
 * header) and counted on the server by `withApiErrorHandling`, by route,
 * beside every API read; nothing else is counted.
 */
import { NextRequest, NextResponse } from 'next/server';

const recorded: string[] = [];
jest.mock('@/lib/observability/metrics', () => {
    const actual = jest.requireActual('@/lib/observability/metrics');
    return { ...actual, recordLiveRefetch: (route: string) => recorded.push(route) };
});

import { apiGet, markLiveRefetch } from '@/lib/data/api-client';
import { withApiErrorHandling } from '@/lib/errors/api';
import { LIVE_REFETCH_HEADER, LIVE_REFETCH_MARK_MS } from '@/lib/live/refetch';

describe('the server counts what the browser marked', () => {
    beforeEach(() => {
        recorded.length = 0;
    });

    const handler = withApiErrorHandling(async () => NextResponse.json({ ok: true }));
    const call = (method: string, headers: Record<string, string> = {}) =>
        handler(new NextRequest('http://localhost/api/t/acme/work-items/rows', { method, headers: new Headers(headers) }), {});

    it('counts a marked GET', async () => {
        await call('GET', { [LIVE_REFETCH_HEADER]: '1' });
        expect(recorded).toHaveLength(1);
    });

    it('counts neither an unmarked GET nor a marked write', async () => {
        await call('GET');
        await call('POST', { [LIVE_REFETCH_HEADER]: '1' });
        expect(recorded).toHaveLength(0);
    });
});

describe('the browser marks the reads a notice caused', () => {
    const fetchMock = jest.fn(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    beforeEach(() => {
        fetchMock.mockClear();
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
    });
    const sentHeader = () => {
        const init = (fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit])[1];
        return (init.headers as Record<string, string> | undefined)?.[LIVE_REFETCH_HEADER];
    };

    it('a read under a marked prefix carries the header, within the mark\'s window only', async () => {
        const now = Date.now();
        markLiveRefetch('/api/t/acme/cycles', now);
        await apiGet('/api/t/acme/cycles/c1');
        expect(sentHeader()).toBe('1');
        await apiGet('/api/t/acme/projects');
        expect(sentHeader()).toBeUndefined();
        markLiveRefetch('/api/t/acme/cycles', now - LIVE_REFETCH_MARK_MS - 1);
        await apiGet('/api/t/acme/cycles/c1');
        expect(sentHeader()).toBeUndefined();
    });
});
