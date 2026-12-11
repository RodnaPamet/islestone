/**
 * The H2 permission matrix: the automation routes (sub-phase 5.1a; decision 616: Owners and Admins build, Members
 * view). The expected table is `table.ts`; the driver is `harness.ts`. Only NextAuth's cookie decode and the job queue
 * are replaced (a "Run again" enqueues its dispatch).
 */
import { DB_AVAILABLE } from '../db-helper';

const mockAuth = jest.fn();
jest.mock('@/auth', () => ({ auth: () => mockAuth() }));
const mockJobs = new Map<string, { id: string; name: string; data: unknown }>();
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: async (name: string, data: unknown) => {
        const id = `matrix-job-${mockJobs.size + 1}`;
        mockJobs.set(id, { id, name, data });
        return { id };
    },
    getQueue: () => ({ getJob: async () => null }),
}));

import { describeMatrix } from './harness';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('the permission matrix: automations', () => {
    describeMatrix('automations', `pmau${Date.now().toString(36)}`, mockAuth);
});
