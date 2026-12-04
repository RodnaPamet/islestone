/**
 * Unit coverage for the watcher notification helper. Watching a work item
 * must deliver activity (comment / status / assign) to the bell.
 *
 *   1. dedupeKey shape keys on kind + discriminator so distinct events
 *      don't collapse, but a retry of the same event dedupes.
 *   2. one bell row per watcher, type WORK_ITEM_WATCH_UPDATE, the caller's link.
 *   3. empty watcher set is a no-op (no createMany).
 *   4. a muted type writes and records nothing.
 *   5. a `notification` change notice per watcher on insert, none on a
 *      duplicate (4.3a, decision 426).
 *
 * Copied from inflect-compliance `tests/unit/notifications/watcher.test.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (task fields renamed to work-item
 * fields, the muted case added).
 */

import {
    buildWatcherDedupeKey,
    createWatcherNotifications,
    type WatcherActivity,
} from '@/app-layer/notifications/watcher';
import { openNoticeCollector } from '@/lib/live/collector';

function activity(overrides: Partial<WatcherActivity> = {}): WatcherActivity {
    return {
        tenantId: 'tenant-1',
        workItemId: 'wi-1',
        workItemKey: 'ISL-42',
        workItemTitle: 'Patch the firewall',
        linkUrl: '/t/acme/work-items/wi-1',
        kind: 'commented',
        discriminator: 'comment-1',
        detail: 'new comment added',
        ...overrides,
    };
}

describe('buildWatcherDedupeKey', () => {
    it('keys on tenant:WORK_ITEM_WATCH:item:watcher:kind:discriminator', () => {
        const key = buildWatcherDedupeKey(activity(), 'watcher-1');
        expect(key).toBe('tenant-1:WORK_ITEM_WATCH:wi-1:watcher-1:commented:comment-1');
    });

    it('distinct events (different discriminator) produce distinct keys', () => {
        const a = buildWatcherDedupeKey(activity({ discriminator: 'comment-1' }), 'w1');
        const b = buildWatcherDedupeKey(activity({ discriminator: 'comment-2' }), 'w1');
        expect(a).not.toBe(b);
    });

    it('distinct kinds produce distinct keys', () => {
        const c = buildWatcherDedupeKey(activity({ kind: 'commented', discriminator: 'x' }), 'w1');
        const s = buildWatcherDedupeKey(activity({ kind: 'state_changed', discriminator: 'x' }), 'w1');
        expect(c).not.toBe(s);
    });
});

describe('createWatcherNotifications', () => {
    let createManyMock: jest.Mock;
    let db: {
        notification: { createMany: jest.Mock };
        tenantNotificationSettings: { findUnique: jest.Mock };
        notificationPreference: { findMany: jest.Mock };
    };

    beforeEach(() => {
        createManyMock = jest.fn().mockResolvedValue({ count: 2 });
        db = {
            notification: { createMany: createManyMock },
            tenantNotificationSettings: { findUnique: jest.fn().mockResolvedValue(null) },
            notificationPreference: { findMany: jest.fn().mockResolvedValue([]) },
        };
    });

    it('writes one WORK_ITEM_WATCH_UPDATE row per watcher with the caller\'s link', async () => {
        await createWatcherNotifications(db as never, ['w1', 'w2'], activity({ linkUrl: '/t/acme/work-items/wi-X' }));
        const args = createManyMock.mock.calls[0][0];
        expect(args.skipDuplicates).toBe(true);
        expect(args.data).toHaveLength(2);
        for (const row of args.data) {
            expect(row.type).toBe('WORK_ITEM_WATCH_UPDATE');
            expect(row.title).toBe('Watched work item updated');
            expect(row.linkUrl).toBe('/t/acme/work-items/wi-X');
        }
        expect(args.data.map((r: { userId: string }) => r.userId).sort()).toEqual(['w1', 'w2']);
    });

    it('body carries the item key + label + activity detail', async () => {
        await createWatcherNotifications(db as never, ['w1'], activity({
            workItemKey: 'ISL-9', workItemTitle: 'Rotate keys', detail: 'status changed OPEN → IN_REVIEW',
        }));
        const row = createManyMock.mock.calls[0][0].data[0];
        expect(row.body).toBe('ISL-9 "Rotate keys": status changed OPEN → IN_REVIEW');
    });

    it('writes nothing for a workspace that muted the type ({ created: 0 })', async () => {
        db.tenantNotificationSettings.findUnique.mockResolvedValue({ mutedInAppTypes: ['WORK_ITEM_WATCH_UPDATE'] });
        const result = await createWatcherNotifications(db as never, ['w1', 'w2'], activity());
        expect(result).toEqual({ created: 0 });
        expect(createManyMock).not.toHaveBeenCalled();
    });

    it('leaves out a watcher who switched watch updates off (2.7c), in one batch read', async () => {
        db.notificationPreference.findMany.mockResolvedValue([{ userId: 'w2', inApp: false, emailDelivery: 'OFF' }]);
        createManyMock.mockResolvedValue({ count: 1 });
        await createWatcherNotifications(db as never, ['w1', 'w2'], activity());
        expect(db.notificationPreference.findMany).toHaveBeenCalledTimes(1);
        const data = createManyMock.mock.calls[0][0].data as Array<{ userId: string; workItemId: string }>;
        expect(data.map((r) => r.userId)).toEqual(['w1']);
        expect(data[0]!.workItemId).toBe(activity().workItemId);
    });

    it('is a no-op for an empty watcher set (no createMany, created 0)', async () => {
        const result = await createWatcherNotifications(db as never, [], activity());
        expect(createManyMock).not.toHaveBeenCalled();
        expect(result.created).toBe(0);
    });
});

describe('createWatcherNotifications — the change notice (4.3a)', () => {
    let createManyMock: jest.Mock;
    let db: {
        notification: { createMany: jest.Mock; findMany: jest.Mock };
        tenantNotificationSettings: { findUnique: jest.Mock };
        notificationPreference: { findMany: jest.Mock };
    };

    beforeEach(() => {
        createManyMock = jest.fn();
        db = {
            notification: { createMany: createManyMock, findMany: jest.fn() },
            tenantNotificationSettings: { findUnique: jest.fn().mockResolvedValue(null) },
            notificationPreference: { findMany: jest.fn().mockResolvedValue([]) },
        };
    });

    it('records one content-free `notification` notice per watcher written to', async () => {
        const collector = openNoticeCollector(db, 'tenant-1');
        createManyMock.mockResolvedValueOnce({ count: 2 });
        await createWatcherNotifications(db as never, ['w1', 'w2'], activity(), new Date('2026-07-17T12:00:00Z'));

        expect(collector.intents).toEqual([
            { kind: 'notification', userId: 'w1' },
            { kind: 'notification', userId: 'w2' },
        ]);
        expect(db.notification.findMany).not.toHaveBeenCalled();
    });

    it('records nothing for a muted type', async () => {
        db.tenantNotificationSettings.findUnique.mockResolvedValue({ mutedInAppTypes: ['WORK_ITEM_WATCH_UPDATE'] });
        const collector = openNoticeCollector(db, 'tenant-1');
        await createWatcherNotifications(db as never, ['w1'], activity());
        expect(collector.intents).toEqual([]);
    });

    it('records nothing when skipDuplicates collapses all inserts', async () => {
        const collector = openNoticeCollector(db, 'tenant-1');
        createManyMock.mockResolvedValueOnce({ count: 0 });
        await createWatcherNotifications(db as never, ['w1'], activity());
        expect(collector.intents).toEqual([]);
    });
});
