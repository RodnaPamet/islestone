/**
 * The PAGE_COMMENTED bell records a `notification` change notice (sub-phase
 * 4.3a over 4.1d's writer; owner decision 426; docs/live-updates.md): one
 * content-free notice per recipient into the transaction's collector, none
 * when nothing was written, and never the comment, the page or the row.
 */
jest.mock('@/app-layer/notifications/settings', () => ({
    isInAppTypeEnabled: jest.fn(async (_db: unknown, _tenantId: string, _type: string, userIds: readonly string[]) => new Set(userIds.filter((id) => id !== 'muted'))),
}));
jest.mock('@/lib/observability/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { createPageCommentNotifications } from '@/app-layer/notifications/page-comment';
import { openNoticeCollector } from '@/lib/live/collector';

const TARGET = { tenantId: 't1', pageId: 'pg1', pageTitle: 'Plans', commentId: 'c1', reply: false, linkUrl: 'https://app.test/t/x/pages/pg1?comment=c1', commentedByName: 'Ana' };

function fakeDb(count: number) {
    return { notification: { createMany: jest.fn(async () => ({ count })) } };
}

describe('the PAGE_COMMENTED bell and its change notice', () => {
    it('records one notification notice per recipient the type may ring, after the write', async () => {
        const db = fakeDb(2);
        const collector = openNoticeCollector(db, 't1');
        const result = await createPageCommentNotifications(db as never, ['u1', 'u2', 'u1', 'muted'], TARGET);
        expect(result).toEqual({ created: 2 });
        expect(collector.intents).toEqual([
            { kind: 'notification', userId: 'u1' },
            { kind: 'notification', userId: 'u2' },
        ]);
        expect(JSON.stringify(collector.intents)).not.toMatch(/Plans|pg1|c1|Ana/);
    });

    it('records nothing when no row was written (every bell a duplicate)', async () => {
        const db = fakeDb(0);
        const collector = openNoticeCollector(db, 't1');
        await createPageCommentNotifications(db as never, ['u1'], TARGET);
        expect(collector.intents).toEqual([]);
    });

    it('records nothing and writes nothing when the type rings nobody', async () => {
        const db = fakeDb(1);
        const collector = openNoticeCollector(db, 't1');
        await expect(createPageCommentNotifications(db as never, ['muted'], TARGET)).resolves.toEqual({ created: 0 });
        expect(db.notification.createMany).not.toHaveBeenCalled();
        expect(collector.intents).toEqual([]);
    });
});
