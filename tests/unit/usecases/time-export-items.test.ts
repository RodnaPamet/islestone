/**
 * The time export's items (issue #166). A month's export at 100k names tens of
 * thousands of items; the export used to look them up in chunks of 5,000 full
 * rows (`listByIds`, descriptions decrypted), one read per chunk, so its
 * statements grew with the workspace and its transaction ran past Prisma's
 * 5 s default. It now reads every item's key and title in ONE statement
 * (`keyTitlesByIds`) inside a transaction given `EXPORT_TX_TIMEOUT_MS`.
 */
import { makeRequestContext } from '../../helpers/make-context';

const txOptions: unknown[] = [];
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: async (_ctx: unknown, cb: (db: unknown) => Promise<unknown>, options?: unknown) => {
        txOptions.push(options);
        return cb({});
    },
}));
jest.mock('@/app-layer/events/audit', () => ({ logEvent: jest.fn(async () => undefined) }));
jest.mock('@/app-layer/policies/project-visibility', () => ({
    visibleProjects: jest.fn(async () => ({ kind: 'GRANTED', projectIds: ['p1'] })),
}));
jest.mock('@/lib/time/export-xlsx', () => ({ toXlsx: jest.fn(async () => Buffer.from('')) }));

import { MembershipRepository } from '@/app-layer/repositories/MembershipRepository';
import { ProjectRepository } from '@/app-layer/repositories/ProjectRepository';
import { TimeEntryRepository } from '@/app-layer/repositories/TimeEntryRepository';
import { WorkItemRepository } from '@/app-layer/repositories/WorkItemRepository';
import { EXPORT_TX_TIMEOUT_MS, exportTimeEntries } from '@/app-layer/usecases/time-totals';

const ITEMS = 12_000;

function entry(i: number) {
    return {
        id: `e${i}`,
        userId: 'u1',
        projectId: 'p1',
        workItemId: i === 0 ? null : `w${i % ITEMS}`,
        workDate: new Date('2026-11-02T00:00:00Z'),
        minutes: 30,
        billable: false,
        description: null,
        frozenRateMinor: null,
        frozenRateLevel: null,
    };
}

describe('the time export reads its items in one statement (issue #166)', () => {
    afterEach(() => jest.restoreAllMocks());

    it('looks up every item once, by key and title, and never in chunks of full rows', async () => {
        const rows = Array.from({ length: ITEMS + 1 }, (_, i) => entry(i));
        jest.spyOn(TimeEntryRepository, 'forExport').mockResolvedValue(rows as never);
        jest.spyOn(ProjectRepository, 'labelsForTime').mockResolvedValue([{ id: 'p1', keyPrefix: 'ISL' }] as never);
        jest.spyOn(MembershipRepository, 'contactsOf').mockResolvedValue([{ id: 'u1', name: 'Ada' }] as never);
        const listByIds = jest.spyOn(WorkItemRepository, 'listByIds');
        // w1 is visible; every other item is out of a GRANTED reader's sight.
        const keyTitles = jest.spyOn(WorkItemRepository, 'keyTitlesByIds').mockResolvedValue([{ id: 'w1', number: 7, title: 'Seven', keyPrefix: 'ISL' }]);

        const ctx = makeRequestContext('MEMBER', { tenantId: 'tenant-1', userId: 'u1' });
        const file = await exportTimeEntries(ctx, { filter: { from: '2026-11-01', to: '2026-11-30' }, format: 'csv' });

        expect(listByIds).not.toHaveBeenCalled();
        expect(keyTitles).toHaveBeenCalledTimes(1);
        expect(new Set(keyTitles.mock.calls[0]![3] as string[]).size).toBe(ITEMS);
        expect((keyTitles.mock.calls[0]![3] as string[]).length).toBe(ITEMS);
        expect(txOptions.at(-1)).toEqual({ timeout: EXPORT_TX_TIMEOUT_MS });
        expect(EXPORT_TX_TIMEOUT_MS).toBeGreaterThan(5_000);

        const csv = file.body.toString('utf8');
        expect(file.rows).toBe(ITEMS + 1);
        expect(csv).toContain('ISL-7');
        expect(csv).toContain('Seven');
        expect(csv).toContain('Deleted item');
        expect(csv).toContain('Item you cannot see');
    });
});
