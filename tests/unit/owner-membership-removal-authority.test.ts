/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles that stand
 * in for a Prisma client; the file-level disable is this repo's standard for
 * the shape. */
/**
 * Only an OWNER deactivates or removes an OWNER membership.
 *
 * Copied from inflect-compliance (5528464fc54a8681956f3b9ce23ca9c075f0420e);
 * its AI_ADMIN half waits for Phase 6.
 *
 * The members page lets an ADMIN deactivate and remove members, and both
 * usecases guarded only the LAST active OWNER. So whenever a tenant had two
 * OWNERs, an ADMIN — who cannot even change an OWNER's role — could switch
 * one off or delete their membership. `admin.owner_management` is the key the
 * role change already asks for an OWNER target; deactivate and remove now ask
 * it too, before any write. The last-OWNER guard is unchanged and still
 * applies to an OWNER doing it.
 * Both refusals carry the named reason
 * `ENDING_OWNER_MANAGED_MEMBERSHIP_IS_OWNER_TIER`.
 */
import { strictMock } from '../helpers/strict-mock';

jest.mock('@/lib/db-context', () => ({ runInTenantContext: jest.fn() }));
jest.mock('@/app-layer/events/audit', () => ({ logEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/audit', () =>
    strictMock('@/lib/audit', jest.requireActual('@/lib/audit'), {
        appendAuditEntry: jest.fn().mockResolvedValue({ id: 'a', entryHash: 'h', previousHash: null }),
        appendAuditEntryOrQueue: jest.fn().mockResolvedValue({ recorded: 'chain', auditId: 'a' }),
    }),
);

import { makeRequestContext } from '../helpers/make-context';
import { runInTenantContext } from '@/lib/db-context';
import { ForbiddenError } from '@/lib/errors/types';
import { OWNER_MANAGED_MEMBERSHIP_END_REFUSAL } from '@/lib/roles';
import { deactivateTenantMember, removeTenantMember } from '@/app-layer/usecases/tenant-admin';

const mockRunInTx = runInTenantContext as jest.MockedFunction<any>;

const owner = () => makeRequestContext('OWNER', { tenantId: 'tenant-1', userId: 'owner-1' });
const admin = () => makeRequestContext('ADMIN', { tenantId: 'tenant-1', userId: 'admin-1' });

/** A transaction client holding one membership in a tenant with `owners` ACTIVE OWNERs. */
function membershipDb(membership: { role: string; status?: string }, owners = 2) {
    const row = {
        id: 'm-1',
        userId: 'u-1',
        tenantId: 'tenant-1',
        status: 'ACTIVE',
        customRoleId: null,
        user: { id: 'u-1', name: 'U', email: 'u@example.com' },
        ...membership,
    };
    const db = {
        $executeRawUnsafe: jest.fn().mockResolvedValue(0),
        // ADR 0003 §1 step 2: removal unassigns the member's work items first (2.2).
        // H2 (decision 173): the removal locks the member's items first, in id order.
        $queryRaw: jest.fn().mockResolvedValue([]),
        workItem: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        customFieldValue: { findMany: jest.fn().mockResolvedValue([]) },
        workItemTemplate: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        // Sub-phase 3.2a: goals and initiatives the member leads lose their lead.
        goal: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        initiative: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        // Sub-phase 3.4b: the member's running timer is stopped (none here); the timer lock is a raw statement.
        timeEntry: { findFirst: jest.fn().mockResolvedValue(null) },
        // Roadmap 3.3b: the member's calendar connections move to DISCONNECTING.
        calendarConnection: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        // Sub-phase 3.6d: the removed member's personal dashboards.
        dashboard: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        // Sub-phase 5.2a: the removed member's API keys, revoked.
        tenantApiKey: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        // 5.5a: the import sources they connected lose their credentials (decision 722).
        importSource: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        // Sub-phase 2.8a: the member's reviewer rows still asked are withdrawn first.
        workItemReviewer: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        tenantMembership: {
            findFirst: jest.fn().mockResolvedValue(row),
            count: jest.fn().mockResolvedValue(owners),
            update: jest.fn(async (args: { data: Record<string, unknown> }) => ({ ...row, ...args.data })),
            delete: jest.fn().mockResolvedValue(row),
        },
    };
    mockRunInTx.mockImplementation(async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn(db));
    return db;
}

beforeEach(() => jest.clearAllMocks());

describe('deactivating an OWNER', () => {
    it('is refused to an ADMIN even when another OWNER remains, and nothing is written', async () => {
        const db = membershipDb({ role: 'OWNER' }, 2);
        await expect(deactivateTenantMember(admin(), { membershipId: 'm-1' })).rejects.toThrow(ForbiddenError);
        await expect(deactivateTenantMember(admin(), { membershipId: 'm-1' })).rejects.toThrow(
            /Only OWNERs can deactivate an OWNER membership/,
        );
        expect(db.tenantMembership.update).not.toHaveBeenCalled();
    });

    it('is allowed to an OWNER when another OWNER remains', async () => {
        const db = membershipDb({ role: 'OWNER' }, 2);
        await deactivateTenantMember(owner(), { membershipId: 'm-1' });
        expect(db.tenantMembership.update).toHaveBeenCalledTimes(1);
    });

    it('still refuses the last OWNER, to an OWNER too', async () => {
        const db = membershipDb({ role: 'OWNER' }, 1);
        await expect(deactivateTenantMember(owner(), { membershipId: 'm-1' })).rejects.toThrow(
            /Cannot deactivate the last OWNER/,
        );
        expect(db.tenantMembership.update).not.toHaveBeenCalled();
    });
});

describe('removing an OWNER', () => {
    it.each(['ACTIVE', 'DEACTIVATED'])('is refused to an ADMIN for a %s OWNER, and nothing is deleted', async (status) => {
        const db = membershipDb({ role: 'OWNER', status }, 2);
        await expect(removeTenantMember(admin(), { membershipId: 'm-1' })).rejects.toThrow(
            /Only OWNERs can remove an OWNER membership/,
        );
        expect(db.tenantMembership.delete).not.toHaveBeenCalled();
    });

    it('is allowed to an OWNER when another OWNER remains', async () => {
        const db = membershipDb({ role: 'OWNER' }, 2);
        await removeTenantMember(owner(), { membershipId: 'm-1' });
        expect(db.tenantMembership.delete).toHaveBeenCalledTimes(1);
    });
});

describe('the OWNER refusals carry the named reason', () => {
    it('deactivate and remove both say ENDING_OWNER_MANAGED_MEMBERSHIP_IS_OWNER_TIER', async () => {
        membershipDb({ role: 'OWNER' }, 2);
        for (const run of [deactivateTenantMember, removeTenantMember]) {
            const err = await run(admin(), { membershipId: 'm-1' }).catch((e) => e);
            expect(err.details).toEqual({ reason: OWNER_MANAGED_MEMBERSHIP_END_REFUSAL });
        }
    });
});

describe('members below OWNER are unchanged', () => {
    it.each(['ADMIN', 'MEMBER', 'VIEWER'])('an ADMIN still deactivates and removes a %s', async (role) => {
        const db = membershipDb({ role }, 2);
        await deactivateTenantMember(admin(), { membershipId: 'm-1' });
        expect(db.tenantMembership.update).toHaveBeenCalledTimes(1);
        await removeTenantMember(admin(), { membershipId: 'm-1' });
        expect(db.tenantMembership.delete).toHaveBeenCalledTimes(1);
    });
});
