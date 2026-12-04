/**
 * The app process's change-notice hub (sub-phase 4.3a; owner decisions 424,
 * 425, 437 and 439): the fan-out filtered per stream, an `access` notice
 * ending its person's streams, `resync-all` after a resubscribe, the batched
 * re-check, and the verdicts it reads from one statement.
 */
const mockRecheck = jest.fn();
jest.mock('@/app-layer/usecases/change-notice-stream', () => {
    const actual = jest.requireActual('@/app-layer/usecases/change-notice-stream');
    return { ...actual, recheckChangeNoticeStreams: (...a: unknown[]) => mockRecheck(...a) };
});
jest.mock('@/lib/observability/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import {
    _resetChangeNoticeHubForTesting,
    attachChangeNoticeStream,
    deliverChangeNotice,
    reconnectDelayMs,
    recheckOpenStreams,
} from '@/app-layer/live/change-notice-hub';
import type { StreamHolder } from '@/app-layer/usecases/change-notice-stream';
import { getPermissionsForRole } from '@/lib/permissions';
import { _resetOpenNoticeStreamsForTesting, closeOpenNoticeStreams, openNoticeStreamCount } from '@/lib/live/open-notice-streams';
import type { SseChannel } from '@/lib/live/sse-response';
import type { ChangeNotice } from '@/lib/live/notice-schema';

class FakeChannel implements SseChannel {
    readonly events: Array<[string | undefined, string]> = [];
    closed = false;
    last: { event: string; data: string } | undefined;
    teardown: (() => void) | undefined;
    send(event: string | undefined, data: string) {
        if (!this.closed) this.events.push([event, data]);
    }
    close(last?: { event: string; data: string }) {
        if (this.closed) return;
        this.closed = true;
        this.last = last;
        this.teardown?.();
    }
}

let onNotice: ((tenantId: string, n: ChangeNotice) => void) | null = null;
let onReconnect: (() => void) | null = null;
let subscribed = 0;

function holder(userId: string, role: 'OWNER' | 'MEMBER' | 'GUEST' = 'MEMBER'): StreamHolder {
    return {
        viewer: {
            userId,
            permissions: getPermissionsForRole(role),
            visibility: role === 'GUEST' ? { kind: 'GRANTED', projectIds: [] } : { kind: 'ALL' },
        },
        session: { userSessionId: `s-${userId}`, sessionVersion: 0 },
    };
}

function attach(tenantId: string, h: StreamHolder): FakeChannel {
    const ch = new FakeChannel();
    ch.teardown = attachChangeNoticeStream(tenantId, h, ch);
    return ch;
}

const notices = (ch: FakeChannel) => ch.events.filter(([e]) => e === 'notice').map(([, d]) => JSON.parse(d) as ChangeNotice);

beforeEach(() => {
    jest.useFakeTimers();
    mockRecheck.mockReset();
    subscribed = 0;
    _resetOpenNoticeStreamsForTesting();
    _resetChangeNoticeHubForTesting((n, r) => {
        subscribed += 1;
        onNotice = n;
        onReconnect = r;
        return { ready: Promise.resolve(), close: async () => undefined };
    });
});

afterEach(() => {
    _resetChangeNoticeHubForTesting();
    jest.useRealTimers();
});

describe('the hub', () => {
    it('opens one subscription for the process, and says `ready` on every stream', () => {
        const a = attach('t1', holder('u1'));
        const b = attach('t2', holder('u2'));
        expect(subscribed).toBe(1);
        expect(a.events[0]).toEqual(['ready', '{}']);
        expect(b.events[0]).toEqual(['ready', '{}']);
        expect(openNoticeStreamCount()).toBe(2);
    });

    it('fans a notice out to its workspace\'s streams only, filtered per subscriber', () => {
        const member = attach('t1', holder('u1'));
        const guest = attach('t1', holder('g1', 'GUEST'));
        const other = attach('t2', holder('u9'));
        const item: ChangeNotice = { kind: 'workItem', op: 'upsert', id: 'w1', projectId: 'p1', version: 2 };
        onNotice!('t1', item);
        onNotice!('t1', { kind: 'notification', userId: 'g1' });
        expect(notices(member)).toEqual([item]);
        expect(notices(guest)).toEqual([{ kind: 'notification', userId: 'g1' }]);
        expect(notices(other)).toEqual([]);
    });

    it('an `access` notice ends that person\'s streams with `access`, and nobody else\'s', () => {
        const mine = attach('t1', holder('u1'));
        const mine2 = attach('t1', holder('u1'));
        const theirs = attach('t1', holder('u2'));
        deliverChangeNotice('t1', { kind: 'access', userId: 'u1' });
        expect(mine.closed && mine2.closed).toBe(true);
        expect(mine.last).toEqual({ event: 'end', data: '{"reason":"access"}' });
        expect(theirs.closed).toBe(false);
        expect(openNoticeStreamCount()).toBe(1);
    });

    it('a resubscribe tells every open stream to revalidate', () => {
        const a = attach('t1', holder('u1'));
        const b = attach('t2', holder('u2'));
        onReconnect!();
        expect(a.events.at(-1)).toEqual(['resync-all', '{}']);
        expect(b.events.at(-1)).toEqual(['resync-all', '{}']);
    });

    it('a stream lives at most 24 hours, then ends with `renew`', () => {
        const a = attach('t1', holder('u1'));
        jest.advanceTimersByTime(24 * 60 * 60 * 1000);
        expect(a.last).toEqual({ event: 'end', data: '{"reason":"renew"}' });
        expect(openNoticeStreamCount()).toBe(0);
    });

    it('the client going away untracks the stream', () => {
        const a = attach('t1', holder('u1'));
        a.close();
        expect(openNoticeStreamCount()).toBe(0);
        deliverChangeNotice('t1', { kind: 'notification', userId: 'u1' });
        expect(notices(a)).toEqual([]);
    });

    it('the shutdown stage ends every stream with `restart`', () => {
        const a = attach('t1', holder('u1'));
        expect(closeOpenNoticeStreams()).toEqual({ closed: 1, failed: 0 });
        expect(a.last).toEqual({ event: 'end', data: '{"reason":"restart"}' });
    });

    it('asks a reconnect delay of 1 to 5 seconds', () => {
        expect(reconnectDelayMs(() => 0)).toBe(1_000);
        expect(reconnectDelayMs(() => 0.999_999)).toBe(4_999);
    });
});

describe('the batched re-check', () => {
    it('asks once per workspace with open streams, and ends every stream that is not ok', async () => {
        const ok = attach('t1', holder('u1'));
        const gone = attach('t1', holder('u2'));
        const changed = attach('t2', holder('u3'));
        mockRecheck.mockImplementation(async (tenantId: string, holders: StreamHolder[]) =>
            holders.map((h) => (h.viewer.userId === 'u2' ? 'access' : h.viewer.userId === 'u3' ? 'changed' : 'ok')),
        );
        await expect(recheckOpenStreams()).resolves.toEqual({ checked: 3, ended: 2 });
        expect(mockRecheck).toHaveBeenCalledTimes(2);
        expect(ok.closed).toBe(false);
        expect(gone.last).toEqual({ event: 'end', data: '{"reason":"access"}' });
        expect(changed.last).toEqual({ event: 'end', data: '{"reason":"access"}' });
    });

    it('a failed re-check decides nothing: the next minute tries again', async () => {
        const a = attach('t1', holder('u1'));
        mockRecheck.mockRejectedValue(new Error('db down'));
        await expect(recheckOpenStreams()).resolves.toEqual({ checked: 0, ended: 0 });
        expect(a.closed).toBe(false);
    });

    it('runs every 60 seconds once a stream is open', async () => {
        attach('t1', holder('u1'));
        mockRecheck.mockResolvedValue(['ok']);
        await jest.advanceTimersByTimeAsync(60_000);
        expect(mockRecheck).toHaveBeenCalledTimes(1);
    });
});
