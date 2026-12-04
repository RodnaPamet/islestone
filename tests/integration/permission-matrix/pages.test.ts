/**
 * The H2 permission matrix: the pages routes (owner decisions 175 and
 * 176). The expected table is `table.ts`; the driver is `harness.ts`.
 * Only NextAuth's cookie decode (and its JWT read, which the
 * collaboration-token route makes) and the job queue are replaced.
 */
import { DB_AVAILABLE } from '../db-helper';

const mockAuth = jest.fn();
jest.mock('@/auth', () => ({ auth: () => mockAuth() }));
// The collaboration-token route reads the sign-in session its token binds
// from the session JWT (4.1b); here it is the caller's mocked session.
jest.mock('next-auth/jwt', () => ({
    getToken: async () => {
        const session = (await mockAuth()) as { user?: { id?: string } } | null;
        return session?.user?.id ? { userId: session.user.id, userSessionId: 'matrixsession', sessionVersion: 0 } : null;
    },
}));
const mockJobs = new Map<string, { id: string; name: string; data: unknown }>();
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: async (name: string, data: unknown) => {
        const id = `matrix-job-${mockJobs.size + 1}`;
        mockJobs.set(id, { id, name, data });
        return { id };
    },
    getQueue: () => ({
        getJob: async (id: string) => {
            const job = mockJobs.get(id);
            return job ? { ...job, progress: 0, returnvalue: null, failedReason: null, getState: async () => 'waiting' } : null;
        },
    }),
}));

// 4.1e: the collaboration server's private port, answered as the server
// answers a save or a restore it stored (the integration suite
// page-versions.test.ts drives the real server).
jest.mock('@/lib/collab/internal', () => {
    const actual = jest.requireActual('@/lib/collab/internal');
    return {
        ...actual,
        applyPageChange: async (change: { change: { kind: string; versionId?: string } }) =>
            change.change.kind === 'restoreVersion'
                ? { applied: true, stored: true, version: { id: change.change.versionId, number: 1 }, beforeRestoreVersion: { id: 'matrixbefore', number: 2 } }
                : { stored: true, version: { id: 'matrixsaved', number: 2 } },
    };
});

import { describeMatrix } from './harness';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('the permission matrix: pages', () => {
    describeMatrix('pages', `pmpg${Date.now().toString(36)}`, mockAuth);
});
