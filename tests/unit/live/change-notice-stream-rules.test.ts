/**
 * The change-notice stream's rules (sub-phase 4.3a; owner decisions 424 and
 * 437): who may open one, and the verdicts of the batched 60-second re-check.
 */
const mockStreamRecheck = jest.fn();
jest.mock('@/app-layer/repositories/MembershipRepository', () => ({
    MembershipRepository: { streamRecheck: (...a: unknown[]) => mockStreamRecheck(...a) },
}));
jest.mock('@/lib/db-context', () => ({
    runInTenantReadContext: async (_ctx: unknown, fn: (db: unknown) => unknown) => fn({}),
}));
jest.mock('@/app-layer/context-system', () => ({
    buildTenantSystemJobContext: async ({ tenantId }: { tenantId: string }) => ({ tenantId, userId: `sys_${tenantId}` }),
}));

import { openChangeNoticeStream, recheckChangeNoticeStreams, type StreamHolder } from '@/app-layer/usecases/change-notice-stream';
import type { RequestContext } from '@/app-layer/types';
import { getPermissionsForRole } from '@/lib/permissions';

const NOW = new Date('2026-12-03T12:00:00Z');
const LATER = new Date('2026-12-04T12:00:00Z');

function ctx(over: Partial<RequestContext> = {}): RequestContext {
    return {
        requestId: 'r',
        userId: 'u1',
        tenantId: 't1',
        role: 'MEMBER',
        permissions: { canRead: true, canWrite: true, canAdmin: false, canExport: false },
        appPermissions: getPermissionsForRole('MEMBER'),
        ...over,
    } as RequestContext;
}

describe('opening a stream', () => {
    it('holds the caller\'s permissions, visibility by role and session', () => {
        const h = openChangeNoticeStream(ctx(), { userSessionId: 's1', sessionVersion: 2 });
        expect(h.viewer).toEqual({ userId: 'u1', permissions: getPermissionsForRole('MEMBER'), visibility: { kind: 'ALL' } });
        expect(h.session).toEqual({ userSessionId: 's1', sessionVersion: 2 });
        const guest = openChangeNoticeStream(ctx({ role: 'GUEST', appPermissions: getPermissionsForRole('GUEST') }), { userSessionId: 's1', sessionVersion: 0 });
        expect(guest.viewer.visibility).toEqual({ kind: 'GRANTED', projectIds: [] });
    });

    it('refuses an API key or an agent (403 NOT_A_PERSON) and a request with no sign-in session (401)', () => {
        expect(() => openChangeNoticeStream(ctx({ apiKeyId: 'k1' } as Partial<RequestContext>), null)).toThrow(expect.objectContaining({ status: 403, details: expect.objectContaining({ reason: 'NOT_A_PERSON' }) }));
        expect(() => openChangeNoticeStream(ctx(), null)).toThrow(expect.objectContaining({ status: 401 }));
    });
});

describe('the batched re-check', () => {
    const h = (userId: string, sessionVersion = 0, role: 'MEMBER' | 'VIEWER' = 'MEMBER'): StreamHolder => ({
        viewer: { userId, permissions: getPermissionsForRole(role), visibility: { kind: 'ALL' } },
        session: { userSessionId: `s-${userId}`, sessionVersion },
    });
    const row = (userId: string, over: Record<string, unknown> = {}) => ({
        userId,
        userSessionId: `s-${userId}`,
        status: 'ACTIVE',
        role: 'MEMBER',
        customRoleBase: null,
        customRoleGrants: null,
        sessionVersion: 0,
        sessionUserId: userId,
        revokedAt: null,
        expiresAt: LATER,
        ...over,
    });

    it('reads once for every open stream of the workspace, and answers each', async () => {
        mockStreamRecheck.mockResolvedValue([
            row('ok'),
            row('revoked', { revokedAt: NOW }),
            row('expired', { expiresAt: NOW }),
            row('reversioned', { sessionVersion: 1 }),
            row('borrowed', { sessionUserId: 'someone-else' }),
            row('deactivated', { status: 'DEACTIVATED' }),
            row('demoted', { role: 'VIEWER' }),
        ]);
        const holders = ['ok', 'revoked', 'expired', 'reversioned', 'borrowed', 'deactivated', 'demoted', 'removed'].map((u) => h(u));
        await expect(recheckChangeNoticeStreams('t1', holders, NOW)).resolves.toEqual([
            'ok', 'access', 'access', 'access', 'access', 'access', 'changed', 'access',
        ]);
        expect(mockStreamRecheck).toHaveBeenCalledTimes(1);
        expect(mockStreamRecheck.mock.calls[0]![2]).toHaveLength(8);
    });

    it('a custom role is resolved as everywhere else (permissionsForMembership)', async () => {
        mockStreamRecheck.mockResolvedValue([row('u1', { role: 'MEMBER', customRoleBase: 'VIEWER', customRoleGrants: null })]);
        await expect(recheckChangeNoticeStreams('t1', [h('u1', 0, 'VIEWER')], NOW)).resolves.toEqual(['ok']);
    });

    it('reads nothing for no streams', async () => {
        mockStreamRecheck.mockClear();
        await expect(recheckChangeNoticeStreams('t1', [], NOW)).resolves.toEqual([]);
        expect(mockStreamRecheck).not.toHaveBeenCalled();
    });
});
