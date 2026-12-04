/**
 * H4 "Type spoofing" at the job level (sub-phase 4.4a; docs/porting/maps/4.4.md,
 * "H4 and 4.4"; owner decision 454): the real `file-check` usecase on
 * fixtures whose names lie. Each is stored with its DETECTED type, never the
 * name's or a declared one (an upload carries none: the browser's type is
 * never read); a Windows executable named `.pdf` is refused `TYPE_REFUSED`.
 * That downloads carry `attachment` and `nosniff` and nothing is previewed is
 * 4.4b's half of the line (`file-download` routes).
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PrismaClient } from '@prisma/client';

import { buildTenantSystemJobContext } from '@/app-layer/context-system';
import type { RequestContext } from '@/app-layer/types';
import { checkUpload } from '@/app-layer/usecases/file-check';
import { reserveUpload } from '@/app-layer/usecases/file-upload';
import { stagedUploadPath } from '@/lib/files/config';
import { FakeScanner } from '@/lib/files/fake-scanner';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';
import { resetStorageProviders } from '@/lib/storage';
import { LocalFileStorage } from '@/lib/storage/local-provider';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { seedWorkItem, seedWorkWorld } from '../helpers/work-fixture';
import { zipOf } from '../helpers/zip-fixture';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `fsp${Date.now().toString(36)}`;

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c636000010000050001' + '0d0a2db40000000049454e44ae426082', 'hex');
const HTML = Buffer.from('<!doctype html><html><head><script>fetch("/api/t/x/admin")</script></head><body>hi</body></html>');
const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>');
const EXE = Buffer.concat([Buffer.from('4d5a90000300000004000000ffff0000b800000000000000400000000000000000000000', 'hex'), Buffer.alloc(512, 0)]);

describeFn('the file check against spoofed types (H4, 4.4a)', () => {
    let prisma: PrismaClient;
    let member: RequestContext;
    let system: RequestContext;
    let itemId = '';
    let root = '';
    let storage: LocalFileStorage;
    const saved: Record<string, string | undefined> = {};

    async function check(bytes: Buffer, fileName: string) {
        const upload = await reserveUpload(member, { parent: 'WORK_ITEM', workItemId: itemId, commentId: null, pageId: null, intakeRequestId: null, placement: 'LISTED', fileName, byteCount: BigInt(bytes.length), completed: true });
        await fs.mkdir(path.dirname(stagedUploadPath(upload.id)), { recursive: true });
        await fs.writeFile(stagedUploadPath(upload.id), bytes);
        const outcome = await checkUpload(system, upload.id, { scanner: new FakeScanner(), storage });
        const after = await prisma.fileUpload.findUniqueOrThrow({ where: { id: upload.id } });
        const file = after.storedFileId ? await prisma.storedFile.findUniqueOrThrow({ where: { id: after.storedFileId } }) : null;
        return { outcome, upload: after, file };
    }

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'isl-files-spoof-'));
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
        const world = await seedWorkWorld(prisma, tenantId, { keyPrefix: 'SPF' });
        itemId = (await seedWorkItem(prisma, tenantId, world, { title: 'Item', createdByUserId: u.id, sortKey: 'V' })).id;
    });

    afterAll(async () => {
        await resetDatabase(prisma);
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        resetStorageProviders();
        await fs.rm(root, { recursive: true, force: true });
    });

    it('stores an HTML page named .png as text, never as an image', async () => {
        const { outcome, file } = await check(HTML, 'holiday.png');
        expect(outcome).toBe('CLEAN');
        expect(file!.contentType).toBe('text/plain');
    });

    it('stores an SVG named .png with its detected type, never image/png', async () => {
        const { outcome, file } = await check(SVG, 'logo.png');
        expect(outcome).toBe('CLEAN');
        expect(file!.contentType).not.toBe('image/png');
        expect(file!.contentType).not.toMatch(/^image\/(png|jpeg|gif|webp)$/);
    });

    it('refuses a Windows executable named .pdf as TYPE_REFUSED and stores nothing', async () => {
        const { outcome, upload, file } = await check(EXE, 'invoice.pdf');
        expect(outcome).toBe('TYPE_REFUSED');
        expect(upload.failure).toBe('TYPE_REFUSED');
        expect(file).toBeNull();
        expect(await prisma.attachment.count({ where: { storedFileId: upload.id } })).toBe(0);
    });

    it('stores a PNG with a ZIP appended as the PNG its head says it is', async () => {
        const { outcome, file } = await check(Buffer.concat([PNG, zipOf([{ name: 'payload.txt', data: Buffer.from('x') }])]), 'photo.png');
        expect(outcome).toBe('CLEAN');
        expect(file!.contentType).toBe('image/png');
    });

    it('stores a ZIP named .png as a ZIP', async () => {
        const { outcome, file } = await check(zipOf([{ name: 'a.txt', data: Buffer.from('hello') }]), 'pretty.png');
        expect(outcome).toBe('CLEAN');
        expect(file!.contentType).toBe('application/zip');
    });
});
