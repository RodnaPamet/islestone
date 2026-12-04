/**
 * The H2 permission matrix: the notifications routes (owner decisions 175 and
 * 176). The expected table is `table.ts`; the driver is `harness.ts`.
 * Only NextAuth's cookie decode (and its JWT read, which the change-notice
 * stream makes to bind its sign-in session) and the job queue are replaced.
 */
import { DB_AVAILABLE } from '../db-helper';

const mockAuth = jest.fn();
jest.mock('@/auth', () => ({ auth: () => mockAuth() }));
// The change-notice stream binds the sign-in session it re-checks (4.3a);
// here it is the caller's mocked session.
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

import { _resetChangeNoticeHubForTesting } from '@/app-layer/live/change-notice-hub';

import { describeMatrix } from './harness';

// The stream's hub holds one Redis subscriber for the process; close it.
afterAll(() => _resetChangeNoticeHubForTesting());

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('the permission matrix: notifications', () => {
    describeMatrix('notifications', `pmnt${Date.now().toString(36)}`, mockAuth);
});
