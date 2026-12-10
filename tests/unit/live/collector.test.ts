/**
 * The change-notice collector (sub-phase 4.3a; owner decisions 427, 428 and
 * 437): recording into the transaction's collector, the resolution before
 * the commit, coalescing and the resync threshold, the workspace's rate, and
 * that only a committed transaction publishes.
 */
const mockPublish = jest.fn(async (..._args: unknown[]) => true);
jest.mock('@/lib/collab/notices', () => {
    const actual = jest.requireActual('@/lib/collab/notices');
    return { ...actual, publishChangeNotices: (...args: unknown[]) => mockPublish(...args) };
});
jest.mock('@/lib/observability/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import {
    NOTICE_INTENT_MAX,
    RESYNC_THRESHOLD,
    coalesceNotices,
    collectorOf,
    itemNotices,
    itemPartNotices,
    notificationNotices,
    openNoticeCollector,
    publishCollectedNotices,
    recordNotice,
    refuseNotices,
    resolveCollectedNotices,
    rowNotices,
    type RowResolver,
} from '@/lib/live/collector';
import { NOTICE_RATE_BURST, NOTICE_RATE_PER_SECOND, _resetNoticeRateForTesting, admitNotices } from '@/lib/live/notice-rate';
import type { ChangeNotice } from '@/lib/live/notice-schema';

beforeEach(() => {
    mockPublish.mockClear();
    _resetNoticeRateForTesting();
});

/** A fake transaction client whose `$queryRaw` answers the item and project reads. */
function fakeTx(rows: { items?: Array<{ id: string; projectId: string; version: number; deleted: boolean }>; projects?: Array<{ id: string; version: number }> } = {}) {
    const statements: string[] = [];
    const tx = {
        $queryRaw: jest.fn(async (sql: { strings?: readonly string[]; sql?: string }) => {
            const text = sql.sql ?? (sql.strings ?? []).join('?');
            statements.push(text);
            if (text.includes('FROM "WorkItem"')) return rows.items ?? [];
            if (text.includes('FROM "Project"')) return rows.projects ?? [];
            return [];
        }),
    };
    return { tx, statements };
}

describe('recording', () => {
    it('records into the collector bound to the transaction, and nowhere else', () => {
        const { tx } = fakeTx();
        const c = openNoticeCollector(tx, 't1');
        recordNotice(tx, 't1', ...itemNotices('upsert', ['a', 'a', 'b'], { projectId: 'p1' }));
        expect(c.intents).toEqual([
            { kind: 'workItem', op: 'upsert', id: 'a', projectId: 'p1' },
            { kind: 'workItem', op: 'upsert', id: 'b', projectId: 'p1' },
        ]);
        expect(collectorOf({})).toBeUndefined();
    });

    it('a read context refuses to record: a read that writes is a programming error', () => {
        const tx = {};
        refuseNotices(tx, 't1');
        expect(() => recordNotice(tx, 't1', ...notificationNotices(['u1']))).toThrow(/read context/);
    });

    it('a notice for another workspace than the transaction is dropped', () => {
        const tx = {};
        const c = openNoticeCollector(tx, 't1');
        recordNotice(tx, 't2', ...notificationNotices(['u1']));
        expect(c.intents).toEqual([]);
    });

    it('counts and drops what passes the per-transaction bound', () => {
        const tx = {};
        const c = openNoticeCollector(tx, 't1');
        recordNotice(tx, 't1', ...itemNotices('upsert', Array.from({ length: NOTICE_INTENT_MAX + 3 }, (_, i) => `i${i}`), { projectId: 'p' }));
        expect(c.intents).toHaveLength(NOTICE_INTENT_MAX);
        expect(c.overflow).toBe(3);
    });

    it('a write through no transaction publishes its complete notices at once (an autocommit), and an incomplete one not at all', async () => {
        const global = { $transaction: jest.fn() };
        recordNotice(global, 't1', ...notificationNotices(['u1']), ...itemNotices('upsert', ['a']));
        await new Promise((r) => setImmediate(r));
        expect(mockPublish).toHaveBeenCalledWith('t1', [{ kind: 'notification', userId: 'u1' }]);
        mockPublish.mockClear();
        recordNotice({}, 't1', ...notificationNotices(['u1']));
        await new Promise((r) => setImmediate(r));
        expect(mockPublish).not.toHaveBeenCalled();
    });

    it('part notices skip a missing id, and the helpers carry no content', () => {
        expect(itemPartNotices('comments', ['w1', null, undefined, 'w1'])).toEqual([{ kind: 'workItemPart', id: 'w1', part: 'comments' }]);
        expect(notificationNotices(['u1', 'u1', 'u2'])).toEqual([
            { kind: 'notification', userId: 'u1' },
            { kind: 'notification', userId: 'u2' },
        ]);
    });
});

describe('resolution before the commit', () => {
    it('fills in projects and versions with one statement per table, and turns an upsert of a deleted row into a delete', async () => {
        const { tx, statements } = fakeTx({
            items: [
                { id: 'a', projectId: 'p1', version: 3, deleted: false },
                { id: 'b', projectId: 'p2', version: 7, deleted: true },
            ],
            projects: [{ id: 'p9', version: 4 }],
        });
        const c = openNoticeCollector(tx, 't1');
        recordNotice(tx, 't1', ...itemNotices('upsert', ['a', 'b']), { kind: 'workItemPart', id: 'a', part: 'comments' }, { kind: 'project', op: 'upsert', id: 'p9' });
        await resolveCollectedNotices(tx, c);
        expect(statements).toHaveLength(2);
        expect(c.resolved).toEqual([
            { kind: 'workItem', op: 'upsert', id: 'a', projectId: 'p1', version: 3 },
            { kind: 'workItem', op: 'delete', id: 'b', projectId: 'p2', version: 7 },
            { kind: 'workItemPart', id: 'a', projectId: 'p1', part: 'comments' },
            { kind: 'project', op: 'upsert', id: 'p9', version: 4 },
        ]);
    });

    it('reads nothing when every notice is complete (the create path), and keeps a move\'s first project', async () => {
        const { tx, statements } = fakeTx();
        const c = openNoticeCollector(tx, 't1');
        recordNotice(tx, 't1', { kind: 'workItem', op: 'upsert', id: 'a', projectId: 'p2', fromProjectId: 'p1', version: 1 }, ...notificationNotices(['u1']));
        await resolveCollectedNotices(tx, c);
        expect(statements).toEqual([]);
        expect(c.resolved).toEqual([
            { kind: 'workItem', op: 'upsert', id: 'a', projectId: 'p2', fromProjectId: 'p1', version: 1 },
            { kind: 'notification', userId: 'u1' },
        ]);
    });

    it('drops the notice of an item that is no longer there', async () => {
        const { tx } = fakeTx({ items: [] });
        const c = openNoticeCollector(tx, 't1');
        recordNotice(tx, 't1', ...itemNotices('upsert', ['gone']));
        await resolveCollectedNotices(tx, c);
        expect(c.resolved).toEqual([]);
    });

    it('expands row intents through their repository\'s resolver, once per resolver with every key', async () => {
        const { tx } = fakeTx({ items: [{ id: 'w1', projectId: 'p1', version: 2, deleted: false }] });
        const resolve = jest.fn<ReturnType<RowResolver>, Parameters<RowResolver>>(async () => itemPartNotices('review', ['w1']));
        const c = openNoticeCollector(tx, 't1');
        recordNotice(tx, 't1', ...rowNotices(resolve, ['round:r1']));
        recordNotice(tx, 't1', ...rowNotices(resolve, ['step:s1', 'round:r1']));
        await resolveCollectedNotices(tx, c);
        expect(resolve).toHaveBeenCalledTimes(1);
        expect(resolve.mock.calls[0]![1]).toBe('t1');
        expect(resolve.mock.calls[0]![2]).toEqual(['round:r1', 'step:s1']);
        expect(c.resolved).toEqual([{ kind: 'workItemPart', id: 'w1', projectId: 'p1', part: 'review' }]);
    });

    it('a failed resolver drops its notices and keeps the rest', async () => {
        const { tx } = fakeTx();
        const c = openNoticeCollector(tx, 't1');
        recordNotice(tx, 't1', ...rowNotices(async () => { throw new Error('boom'); }, ['x']), ...notificationNotices(['u1']));
        await resolveCollectedNotices(tx, c);
        expect(c.resolved).toEqual([{ kind: 'notification', userId: 'u1' }]);
    });
});

describe('after the commit', () => {
    it('publishes what was resolved, coalesced, through the one publish function', async () => {
        const { tx } = fakeTx();
        const c = openNoticeCollector(tx, 't1');
        recordNotice(tx, 't1', ...notificationNotices(['u1']), ...notificationNotices(['u1']));
        await resolveCollectedNotices(tx, c);
        await publishCollectedNotices(c);
        expect(mockPublish).toHaveBeenCalledWith('t1', [{ kind: 'notification', userId: 'u1' }]);
    });

    it('a collector never resolved (the transaction threw before its commit) publishes nothing', async () => {
        const c = openNoticeCollector({}, 't1');
        recordNotice({}, 't1', ...notificationNotices(['u1']));
        await publishCollectedNotices(c);
        expect(mockPublish).not.toHaveBeenCalled();
    });

    it('a failed publish never throws into the write it follows', async () => {
        mockPublish.mockRejectedValueOnce(new Error('redis down'));
        const { tx } = fakeTx();
        const c = openNoticeCollector(tx, 't1');
        recordNotice(tx, 't1', ...notificationNotices(['u1']));
        await resolveCollectedNotices(tx, c);
        await expect(publishCollectedNotices(c)).resolves.toBeUndefined();
    });
});

describe('coalescing (decision 437)', () => {
    const item = (id: string, version: number, projectId = 'p1', extra: Partial<ChangeNotice> = {}): ChangeNotice =>
        ({ kind: 'workItem', op: 'upsert', id, projectId, version, ...extra }) as ChangeNotice;

    it('one notice per id and kind: the last operation, the highest version, a move\'s first project kept', () => {
        expect(
            coalesceNotices([
                item('a', 2, 'p1'),
                item('a', 3, 'p2', { fromProjectId: 'p1' } as Partial<ChangeNotice>),
                item('a', 4, 'p3', { fromProjectId: 'p2' } as Partial<ChangeNotice>),
                { kind: 'workItemOrder', id: 'a', projectId: 'p3' },
                { kind: 'workItemOrder', id: 'b', projectId: 'p1' },
            ]),
        ).toEqual([
            { kind: 'workItem', op: 'upsert', id: 'a', projectId: 'p3', fromProjectId: 'p1', version: 4 },
            { kind: 'workItemOrder', id: 'b', projectId: 'p1' },
        ]);
    });

    it(`more than ${RESYNC_THRESHOLD} item notices for one project become one resync, and a moved item's old project resyncs too`, () => {
        const many = Array.from({ length: RESYNC_THRESHOLD + 1 }, (_, i) => item(`i${i}`, 1, 'p1'));
        const moved = item('m', 1, 'p1', { fromProjectId: 'p0' } as Partial<ChangeNotice>);
        const out = coalesceNotices([...many, moved, item('other', 1, 'p2'), { kind: 'notification', userId: 'u1' }]);
        expect(out).toEqual([
            item('other', 1, 'p2'),
            { kind: 'notification', userId: 'u1' },
            { kind: 'resync', projectId: 'p1' },
            { kind: 'resync', projectId: 'p0' },
        ]);
    });

    it(`exactly ${RESYNC_THRESHOLD} stay as they are`, () => {
        const fifty = Array.from({ length: RESYNC_THRESHOLD }, (_, i) => item(`i${i}`, 1, 'p1'));
        expect(coalesceNotices(fifty)).toHaveLength(RESYNC_THRESHOLD);
    });
});

describe('the workspace rate (decision 437)', () => {
    const n = (i: number, projectId = 'p1'): ChangeNotice => ({ kind: 'workItem', op: 'upsert', id: `i${i}`, projectId, version: 1 });

    it(`admits a burst of ${NOTICE_RATE_BURST}, then one resync per project for the rest of the second`, () => {
        const burst = Array.from({ length: NOTICE_RATE_BURST }, (_, i) => n(i));
        expect(admitNotices('t1', burst, 1_000).admitted).toHaveLength(NOTICE_RATE_BURST);
        const { admitted, dropped } = admitNotices('t1', [n(1000), n(1001), n(1002, 'p2'), { kind: 'notification', userId: 'u1' }], 1_000);
        expect(admitted).toEqual([{ kind: 'resync', projectId: 'p1' }, { kind: 'resync', projectId: 'p2' }]);
        expect(dropped).toHaveLength(2);
    });

    it(`refills at ${NOTICE_RATE_PER_SECOND} a second, per workspace`, () => {
        admitNotices('t1', Array.from({ length: NOTICE_RATE_BURST }, (_, i) => n(i)), 0);
        expect(admitNotices('t2', [n(1)], 0).admitted).toHaveLength(1);
        expect(admitNotices('t1', Array.from({ length: 100 }, (_, i) => n(i)), 1_000).admitted).toHaveLength(100);
    });

    it('always admits an access notice: it takes access away', () => {
        admitNotices('t1', Array.from({ length: NOTICE_RATE_BURST }, (_, i) => n(i)), 0);
        expect(admitNotices('t1', [{ kind: 'access', userId: 'u1' }], 0).admitted).toEqual([{ kind: 'access', userId: 'u1' }]);
    });
});
