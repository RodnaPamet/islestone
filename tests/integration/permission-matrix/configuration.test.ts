/**
 * The H2 permission matrix: the workspace configuration routes (owner decisions 175 and
 * 176). The expected table is `table.ts`; the driver is `harness.ts`.
 * Only NextAuth's cookie decode and the job queue are replaced.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { DB_AVAILABLE } from '../db-helper';

// 5.5a: an import's CSV is staged on the upload volume; this suite's own, removed after it.
const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-config-staging-'));
process.env.FILE_UPLOAD_STAGING_PATH = stagingRoot;
afterAll(() => fs.rmSync(stagingRoot, { recursive: true, force: true }));

const mockAuth = jest.fn();
jest.mock('@/auth', () => ({ auth: () => mockAuth() }));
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

import { describeMatrix } from './harness';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('the permission matrix: workspace configuration', () => {
    describeMatrix('configuration', `pmcf${Date.now().toString(36)}`, mockAuth);
});
