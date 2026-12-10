/**
 * Two-tenant isolation of the file tables (sub-phase 4.4a; ISOLATION_TESTED:
 * StoredFile, Attachment, FileUpload, TenantFileUsage, TenantFileSettings,
 * StoredFileRemoval; 4.4b: AttachmentSearchVector). Workspace A holds a checked file, its attachment, its
 * upload, its usage, its settings, a queued removal and (4.4b) its
 * attachment's name vector; workspace B, in its
 * own context, neither reads, changes, deletes nor plants any of them, and
 * its own file check cannot claim A's upload.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PrismaClient } from '@prisma/client';

import { buildTenantSystemJobContext } from '@/app-layer/context-system';
import { SearchVectorRepository } from '@/app-layer/repositories/SearchVectorRepository';
import { checkUpload } from '@/app-layer/usecases/file-check';
import { setFileSettings } from '@/app-layer/usecases/file-settings';
import { reserveUpload } from '@/app-layer/usecases/file-upload';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { stagedUploadPath } from '@/lib/files/config';
import { FakeScanner } from '@/lib/files/fake-scanner';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';
import { resetStorageProviders } from '@/lib/storage';
import { LocalFileStorage } from '@/lib/storage/local-provider';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { seedWorkItem, seedWorkWorld } from '../helpers/work-fixture';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `fiso${Date.now().toString(36)}`;

describeFn('files: two-tenant isolation (4.4a)', () => {
    let prisma: PrismaClient;
    let root = '';
    const saved: Record<string, string | undefined> = {};

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'isl-files-iso-'));
        for (const key of ['STORAGE_PROVIDER', 'FILE_STORAGE_PATH', 'FILE_UPLOAD_STAGING_PATH']) saved[key] = process.env[key];
        process.env.STORAGE_PROVIDER = 'local';
        process.env.FILE_STORAGE_PATH = path.join(root, 'store');
        process.env.FILE_UPLOAD_STAGING_PATH = path.join(root, 'staging');
        resetStorageProviders();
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

    it('an outsider workspace neither reads, changes, deletes nor plants StoredFile, Attachment, FileUpload, TenantFileUsage, TenantFileSettings, StoredFileRemoval or AttachmentSearchVector rows', async () => {
        const tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        const u = await prisma.user.create({ data: { email: `owner-${TAG}@example.test`, name: 'owner' } });
        await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role: 'OWNER' } });
        const owner = makeRequestContext('OWNER', { tenantId, tenantSlug: TAG, userId: u.id, requestId: `${TAG}-owner` });
        const world = await seedWorkWorld(prisma, tenantId, { keyPrefix: 'ISO' });
        const item = await seedWorkItem(prisma, tenantId, world, { title: 'Item', createdByUserId: u.id, sortKey: 'V' });

        const bytes = Buffer.from('plain text file\n');
        const upload = await reserveUpload(owner, { parent: 'WORK_ITEM', workItemId: item.id, commentId: null, pageId: null, intakeRequestId: null, placement: 'LISTED', fileName: 'a.txt', byteCount: BigInt(bytes.length), completed: true });
        const staged = await reserveUpload(owner, { parent: 'WORK_ITEM', workItemId: item.id, commentId: null, pageId: null, intakeRequestId: null, placement: 'LISTED', fileName: 'b.txt', byteCount: BigInt(bytes.length), completed: true });
        await fs.mkdir(path.dirname(stagedUploadPath(upload.id)), { recursive: true });
        await fs.writeFile(stagedUploadPath(upload.id), bytes);
        await fs.writeFile(stagedUploadPath(staged.id), bytes);
        const system = await buildTenantSystemJobContext({ tenantId, job: 'file-check' });
        const storage = new LocalFileStorage(path.join(root, 'store'));
        expect(await checkUpload(system, upload.id, { scanner: new FakeScanner(), storage })).toBe('CLEAN');
        await setFileSettings(owner, { maxFileBytes: null, maxWorkspaceBytes: 1_000_000_000, attachmentsOn: true, intakeEmailAttachments: true });
        await prisma.storedFileRemoval.create({ data: { tenantId, storageKey: `tenants/${tenantId}/files/2026/12/gone`, provider: 'LOCAL' } });
        const fileId = (await prisma.fileUpload.findUniqueOrThrow({ where: { id: upload.id } })).storedFileId!;
        const attachmentId = (await prisma.attachment.findFirstOrThrow({ where: { tenantId } })).id;
        await runInTenantContext(owner, (db) =>
            SearchVectorRepository.replaceForSource(db, owner, { kind: 'attachmentName', attachmentId, workItemId: item.id, pageId: null, commentId: null }, 'quarterly-report.txt'),
        );

        const otherTenant = (await createTenantWithDek({ name: `${TAG}x`, slug: `${TAG}x` })).id;
        const ou = await prisma.user.create({ data: { email: `outsider-${TAG}@example.test`, name: 'outsider' } });
        await prisma.tenantMembership.create({ data: { tenantId: otherTenant, userId: ou.id, role: 'OWNER' } });
        const outsider = makeRequestContext('OWNER', { tenantId: otherTenant, tenantSlug: `${TAG}x`, userId: ou.id, requestId: `${TAG}-outsider` });

        await runInTenantContext(outsider, async (db) => {
            expect(await db.storedFile.count({ where: { tenantId } })).toBe(0);
            expect(await db.attachment.count({ where: { tenantId } })).toBe(0);
            expect(await db.fileUpload.count({ where: { tenantId } })).toBe(0);
            expect(await db.tenantFileUsage.count({ where: { tenantId } })).toBe(0);
            expect(await db.tenantFileSettings.count({ where: { tenantId } })).toBe(0);
            expect(await db.storedFileRemoval.count({ where: { tenantId } })).toBe(0);
            expect(await db.attachmentSearchVector.count({ where: { tenantId } })).toBe(0);
            expect((await db.attachmentSearchVector.updateMany({ where: { tenantId }, data: { revision: 99 } })).count).toBe(0);
            expect((await db.attachmentSearchVector.deleteMany({ where: { tenantId } })).count).toBe(0);
            expect((await db.storedFile.updateMany({ where: { tenantId }, data: { checkAttempts: 5 } })).count).toBe(0);
            expect((await db.fileUpload.updateMany({ where: { tenantId }, data: { failure: 'PARENT_GONE' } })).count).toBe(0);
            expect((await db.tenantFileUsage.updateMany({ where: { tenantId }, data: { byteCount: 0 } })).count).toBe(0);
            expect((await db.tenantFileSettings.updateMany({ where: { tenantId }, data: { attachmentsOn: false } })).count).toBe(0);
            expect((await db.attachment.deleteMany({ where: { tenantId } })).count).toBe(0);
            expect((await db.fileUpload.deleteMany({ where: { tenantId } })).count).toBe(0);
            expect((await db.storedFileRemoval.deleteMany({ where: { tenantId } })).count).toBe(0);
        });
        await expect(runInTenantContext(outsider, (db) => db.tenantFileSettings.create({ data: { tenantId } }))).rejects.toThrow();
        await expect(runInTenantContext(outsider, (db) => db.tenantFileUsage.create({ data: { tenantId } }))).rejects.toThrow();
        await expect(
            runInTenantContext(outsider, (db) => db.attachment.create({ data: { tenantId, storedFileId: fileId, parent: 'WORK_ITEM', workItemId: item.id, createdByUserId: ou.id } })),
        ).rejects.toThrow();
        await expect(
            runInTenantContext(outsider, (db) =>
                db.$executeRaw`INSERT INTO "AttachmentSearchVector" ("id", "tenantId", "attachmentId", "workItemId", "lexemes", "configName", "revision", "updatedAt")
                               VALUES (${`${TAG}-planted`}, ${tenantId}, ${attachmentId}, ${item.id}, to_tsvector('islestone_bg_en', 'planted'), 'islestone_bg_en', 1, now())`,
            ),
        ).rejects.toThrow();
        // The outsider's own check cannot reach A's upload.
        const outsiderSystem = await buildTenantSystemJobContext({ tenantId: otherTenant, job: 'file-check' });
        expect(await checkUpload(outsiderSystem, staged.id, { scanner: new FakeScanner(), storage })).toBe('NOT_FOUND');

        expect(await prisma.storedFile.count({ where: { tenantId } })).toBe(1);
        expect(await prisma.attachment.count({ where: { tenantId } })).toBe(1);
        expect(await prisma.fileUpload.count({ where: { tenantId } })).toBe(2);
        expect(await prisma.storedFileRemoval.count({ where: { tenantId } })).toBe(1);
        expect((await prisma.attachmentSearchVector.findMany({ where: { tenantId }, select: { revision: true } })).map((r) => r.revision)).toEqual([expect.any(Number)]);
        expect((await prisma.attachmentSearchVector.findMany({ where: { tenantId }, select: { revision: true } }))[0]!.revision).not.toBe(99);
        expect((await prisma.tenantFileSettings.findUniqueOrThrow({ where: { tenantId } })).attachmentsOn).toBe(true);
    });
});
