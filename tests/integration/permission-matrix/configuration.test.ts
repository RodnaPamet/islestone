/**
 * The H2 permission matrix: the workspace configuration routes (owner decisions 175 and
 * 176). The expected table is `table.ts`; the driver is `harness.ts`.
 * Only NextAuth's cookie decode and the job queue are replaced.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { DB_AVAILABLE } from '../db-helper';
import type * as FakeImportProvider from '../../helpers/fake-import-provider';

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

// 5.5b: a Jira site's requests go to the fake site (no test reaches a real host); every other
// `safeFetch` is the real one.
jest.mock('@/app-layer/automation/webhook-safety', () => {
    const actual = jest.requireActual('@/app-layer/automation/webhook-safety');
    return {
        ...actual,
        safeFetch: (url: string, init?: RequestInit) => {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const fake = require('../../helpers/fake-import-provider') as typeof FakeImportProvider;
            return fake.isAtlassianUrl(url) ? fake.sharedJiraSite().safeFetch(url, init) : actual.safeFetch(url, init);
        },
    };
});

import { describeMatrix } from './harness';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('the permission matrix: workspace configuration', () => {
    describeMatrix('configuration', `pmcf${Date.now().toString(36)}`, mockAuth);
});
