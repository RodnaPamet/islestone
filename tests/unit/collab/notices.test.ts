/**
 * Change notices (sub-phase 4.1b; ADR 0005 §4 and §8): the strict schema
 * refuses any field beyond kind, op and ids, so a notice can never carry a
 * title, a name or a value; one channel per workspace; publishing never
 * throws for Redis and throws for a notice that does not parse.
 */
const publish = jest.fn();
const exec = jest.fn(async () => []);
jest.mock('@/lib/redis', () => ({ getRedis: () => ({ pipeline: () => ({ publish, exec }) }) }));

import {
    ChangeNoticeSchema,
    accessNotices,
    noticeChannel,
    pageNotices,
    parseChangeNotice,
    publishChangeNotices,
    tenantOfChannel,
    type ChangeNotice,
} from '@/lib/collab/notices';

describe('change notices', () => {
    it('accepts exactly the access and page shapes', () => {
        expect(ChangeNoticeSchema.safeParse({ kind: 'access', userId: 'u1' }).success).toBe(true);
        expect(ChangeNoticeSchema.safeParse({ kind: 'page', op: 'delete', pageId: 'p1' }).success).toBe(true);
        expect(ChangeNoticeSchema.safeParse({ kind: 'page', op: 'scope', pageId: 'p1' }).success).toBe(true);
    });

    it('refuses a notice carrying a title, a name or any other field', () => {
        for (const bad of [
            { kind: 'access', userId: 'u1', name: 'Max' },
            { kind: 'page', op: 'delete', pageId: 'p1', title: 'Secret plans' },
            { kind: 'page', op: 'rename', pageId: 'p1' },
            { kind: 'workItem', id: 'w1' },
            { kind: 'access', userId: 'a b' },
            { kind: 'access' },
        ]) {
            expect(ChangeNoticeSchema.safeParse(bad).success).toBe(false);
        }
    });

    it('parses messages off a channel, dropping anything else', () => {
        expect(parseChangeNotice('{"kind":"access","userId":"u1"}')).toEqual({ kind: 'access', userId: 'u1' });
        expect(parseChangeNotice('{"kind":"access","userId":"u1","title":"x"}')).toBeNull();
        expect(parseChangeNotice('not json')).toBeNull();
        expect(parseChangeNotice('x'.repeat(600))).toBeNull();
    });

    it('has one channel per workspace', () => {
        expect(noticeChannel('t1')).toBe('islestone:notices:t1');
        expect(tenantOfChannel('islestone:notices:t1')).toBe('t1');
        expect(tenantOfChannel('islestone:other:t1')).toBeNull();
        expect(tenantOfChannel('islestone:notices:a b')).toBeNull();
        expect(() => noticeChannel('a:b')).toThrow();
    });

    it("publishes each notice on the workspace's channel, deduplicated", async () => {
        publish.mockClear();
        await publishChangeNotices('t1', [...accessNotices(['u1', 'u1', 'u2']), ...pageNotices('move', ['p1'])]);
        expect(publish.mock.calls).toEqual([
            ['islestone:notices:t1', '{"kind":"access","userId":"u1"}'],
            ['islestone:notices:t1', '{"kind":"access","userId":"u2"}'],
            ['islestone:notices:t1', '{"kind":"page","op":"move","pageId":"p1"}'],
        ]);
    });

    it('throws before sending a notice that does not parse; swallows a Redis failure', async () => {
        publish.mockClear();
        await expect(publishChangeNotices('t1', [{ kind: 'access', userId: 'u1', title: 'x' } as unknown as ChangeNotice])).rejects.toThrow();
        expect(publish).not.toHaveBeenCalled();
        exec.mockRejectedValueOnce(new Error('redis down'));
        await expect(publishChangeNotices('t1', accessNotices(['u1']))).resolves.toBeUndefined();
    });
});
