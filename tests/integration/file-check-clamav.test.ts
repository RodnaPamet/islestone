/**
 * H4 "Malware test file quarantined" at the job level (sub-phase 4.4a;
 * docs/porting/maps/4.4.md, "H4 and 4.4"; owner decisions 450, 462 and 463),
 * against a real clamd at `CLAMAV_HOST` (the `clamav/clamav` image CI runs,
 * configured as production's: `AlertEncrypted yes`, `AlertExceedsMax yes`):
 *
 *   - the EICAR test string, plain and inside a ZIP, ends QUARANTINED and is
 *     never in the store under `files/`;
 *   - a password-protected ZIP ends UNCHECKED, held under `held/`;
 *   - a clean file ends CLEAN, with the engine and its database named.
 *
 * That a held file is 403 `FILE_HELD` to every role and rings
 * `FILE_QUARANTINED` is 4.4b's half of the line (the read route and the bell).
 * Without `CLAMAV_HOST` the suite is skipped locally and FAILS in CI (`CI`
 * set), so a missing scanner never passes as a green run.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PrismaClient } from '@prisma/client';

import { buildTenantSystemJobContext } from '@/app-layer/context-system';
import type { RequestContext } from '@/app-layer/types';
import { checkUpload } from '@/app-layer/usecases/file-check';
import { reserveUpload } from '@/app-layer/usecases/file-upload';
import { ClamdScanner, parseClamdHost } from '@/lib/files/clamd';
import { stagedUploadPath } from '@/lib/files/config';
import { eicarTestString } from '@/lib/files/fake-scanner';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';
import { resetStorageProviders } from '@/lib/storage';
import { LocalFileStorage } from '@/lib/storage/local-provider';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { seedWorkItem, seedWorkWorld } from '../helpers/work-fixture';
import { zipOf } from '../helpers/zip-fixture';

import { DB_AVAILABLE } from './db-helper';

const clamd = parseClamdHost(process.env.CLAMAV_HOST);
const describeFn = DB_AVAILABLE && (clamd || process.env.CI) ? describe : describe.skip;
const TAG = `fcl${Date.now().toString(36)}`;

describeFn('the file check against a real clamd (H4, 4.4a)', () => {
    let prisma: PrismaClient;
    let member: RequestContext;
    let system: RequestContext;
    let itemId = '';
    let root = '';
    let storage: LocalFileStorage;
    let scanner: ClamdScanner;
    const saved: Record<string, string | undefined> = {};

    async function check(bytes: Buffer, fileName: string) {
        const upload = await reserveUpload(member, { parent: 'WORK_ITEM', workItemId: itemId, commentId: null, pageId: null, intakeRequestId: null, placement: 'LISTED', fileName, byteCount: BigInt(bytes.length), completed: true });
        await fs.mkdir(path.dirname(stagedUploadPath(upload.id)), { recursive: true });
        await fs.writeFile(stagedUploadPath(upload.id), bytes);
        const outcome = await checkUpload(system, upload.id, { scanner, storage });
        const after = await prisma.fileUpload.findUniqueOrThrow({ where: { id: upload.id } });
        const file = after.storedFileId ? await prisma.storedFile.findUniqueOrThrow({ where: { id: after.storedFileId } }) : null;
        return { outcome, upload: after, file };
    }

    async function filesUnderFilesArea(): Promise<string[]> {
        const dir = path.join(root, 'store', 'tenants', system.tenantId, 'files');
        return fs.readdir(dir, { recursive: true }).then((names) => names.map(String), () => []);
    }

    beforeAll(async () => {
        if (!clamd) throw new Error('CLAMAV_HOST is not set: the malware check suite needs a real clamd in CI');
        scanner = new ClamdScanner(clamd);
        expect(await scanner.ping()).toBe(true);
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'isl-files-clam-'));
        for (const key of ['STORAGE_PROVIDER', 'FILE_STORAGE_PATH', 'FILE_UPLOAD_STAGING_PATH']) saved[key] = process.env[key];
        process.env.STORAGE_PROVIDER = 'local';
        process.env.FILE_STORAGE_PATH = path.join(root, 'store');
        process.env.FILE_UPLOAD_STAGING_PATH = path.join(root, 'staging');
        resetStorageProviders();
        storage = new LocalFileStorage(path.join(root, 'store'));
        const tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        const u = await prisma.user.create({ data: { email: `m-${TAG}@example.test`, name: 'member' } });
        await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role: 'MEMBER' } });
        member = makeRequestContext('MEMBER', { tenantId, tenantSlug: TAG, userId: u.id, requestId: `${TAG}-m` });
        system = await buildTenantSystemJobContext({ tenantId, job: 'file-check' });
        const world = await seedWorkWorld(prisma, tenantId, { keyPrefix: 'CLM' });
        itemId = (await seedWorkItem(prisma, tenantId, world, { title: 'Item', createdByUserId: u.id, sortKey: 'V' })).id;
    }, 60_000);

    afterAll(async () => {
        if (!prisma) return;
        await resetDatabase(prisma);
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        resetStorageProviders();
        await fs.rm(root, { recursive: true, force: true });
    });

    it('quarantines the EICAR test string, never under files/', async () => {
        const { outcome, upload, file } = await check(Buffer.from(eicarTestString()), 'eicar.txt');
        expect(outcome).toBe('QUARANTINED');
        expect(upload.failure).toBe('QUARANTINED');
        expect(file!.storageKey).toContain('/held/');
        expect(file!.checkEngine).toMatch(/^ClamAV \d/);
        expect(await filesUnderFilesArea()).not.toContainEqual(expect.stringContaining(file!.id));
    });

    it('quarantines the EICAR test string inside a ZIP', async () => {
        const { outcome, file } = await check(zipOf([{ name: 'inner/eicar.com', data: Buffer.from(eicarTestString()) }]), 'archive.zip');
        expect(outcome).toBe('QUARANTINED');
        expect(file!.storageKey).toContain('/held/');
        expect(await filesUnderFilesArea()).not.toContainEqual(expect.stringContaining(file!.id));
    });

    it('holds a password-protected ZIP as UNCHECKED', async () => {
        const { outcome, upload, file } = await check(zipOf([{ name: 'secret.txt', data: Buffer.from('ciphertext-looking bytes 0123456789') }], { encrypted: true }), 'secret.zip');
        expect(outcome).toBe('UNCHECKED');
        expect(upload.failure).toBe('UNCHECKED');
        expect(file!.storageKey).toContain('/held/');
    });

    it('stores a clean file under files/ with the engine and its database named', async () => {
        const { outcome, file } = await check(Buffer.from('Minutes of the steering meeting\n'), 'minutes.txt');
        expect(outcome).toBe('CLEAN');
        expect(file!.checkEngine).toMatch(/^ClamAV [0-9.]+\/\d+$/);
        expect(await filesUnderFilesArea()).toContainEqual(expect.stringContaining(file!.id));
    });
});
