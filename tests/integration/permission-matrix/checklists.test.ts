/**
 * The H2 permission matrix: the checklists routes (sub-phase 4.5a) and the record routes (4.5b) (owner decisions 175 and
 * 176). The expected table is `table.ts`; the driver is `harness.ts`.
 * Only NextAuth's cookie decode and the job queue are replaced.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
    getQueue: () => ({
        getJob: async (id: string) => {
            const job = mockJobs.get(id);
            return job ? { ...job, progress: 0, returnvalue: null, failedReason: null, getState: async () => 'waiting' } : null;
        },
    }),
}));

import { describeMatrix } from './harness';

// Evidence fixtures (4.5b) go through the product's own upload and check, into a local store of this suite's.
const fileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-checklist-files-'));
process.env.STORAGE_PROVIDER = 'local';
process.env.FILE_STORAGE_PATH = path.join(fileRoot, 'store');
process.env.FILE_UPLOAD_STAGING_PATH = path.join(fileRoot, 'staging');
process.env.NEXT_TEST_MODE = '1';
process.env.FILE_CHECK_FAKE_SCANNER = '1';
afterAll(() => fs.rmSync(fileRoot, { recursive: true, force: true }));

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('the permission matrix: checklists', () => {
    describeMatrix('checklists', `pmcl${Date.now().toString(36)}`, mockAuth);
});
