/**
 * Files: the model, the check, the purge and the removal (sub-phase 4.4a;
 * docs/porting/maps/4.4.md; ADR 0017; owner decisions 448 to 465), against a
 * real Postgres with the local provider in a temporary directory:
 *
 *   - the catalogue: the CHECKs (the key derived from the row, the check's
 *     outcome columns, a held upload naming its file), the write-once
 *     trigger and the removal trigger, a parent's purge cascading to its
 *     attachments;
 *   - the check: CLEAN under `files/`, FOUND quarantined and UNCHECKABLE
 *     held under `held/`, retries by `nextCheckAt` then UNCHECKED, the lease,
 *     no scanner never clean, a refused type, a parent gone, a file purged
 *     while it was checked, usage moved under the counter;
 *   - the sweep's due checks, the purge (held files after 30 days,
 *     soft-deleted attachments, unattached files, usage, FILES_REMOVED) and
 *     the removal drain (per workspace, then a deleted workspace's rows);
 *   - Settings → Files: the read, the refusals, the version, the audit.
 *
 * Two-tenant isolation of the six tables is `files-isolation.test.ts`.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PrismaClient } from '@prisma/client';

import { buildTenantSystemJobContext } from '@/app-layer/context-system';
import { runTenantDekRotation } from '@/app-layer/jobs/tenant-dek-rotation';
import { FileRepository } from '@/app-layer/repositories/FileRepository';
import type { RequestContext } from '@/app-layer/types';
import { purgeWorkspaceAttachments } from '@/app-layer/usecases/attachment-purge';
import { CHECK_RETRY_MINUTES, checkUpload } from '@/app-layer/usecases/file-check';
import { drainFileRemovals } from '@/app-layer/usecases/file-removal';
import { getFileSettings, getFileUsage, setFileSettings } from '@/app-layer/usecases/file-settings';
import { reserveUpload } from '@/app-layer/usecases/file-upload';
import { verifyAuditChain } from '@/lib/audit';
import { runInTenantContext, runWithoutRls } from '@/lib/db/rls-middleware';
import { stagedUploadPath } from '@/lib/files/config';
import type { FileScanner, ScanVerdict } from '@/lib/files/clamd';
import { FakeScanner, eicarTestString } from '@/lib/files/fake-scanner';
import { _resetTenantDekCache, createTenantWithDek, rotateTenantDek } from '@/lib/security/tenant-key-manager';
import { resetStorageProviders } from '@/lib/storage';
import { LocalFileStorage } from '@/lib/storage/local-provider';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { seedWorkItem, seedWorkWorld, type WorkWorld } from '../helpers/work-fixture';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
// The key rotation enqueues its sweep; the queue is a double (no Redis
// connection left open), and the sweep is run directly, as in
// tenant-dek-rotation.test.ts.
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: jest.fn().mockResolvedValue({ id: 'integration-test-job' }),
}));

const TAG = `fil${Date.now().toString(36)}`;

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c636000010000050001' + '0d0a2db40000000049454e44ae426082', 'hex');

async function reasonOf(p: Promise<unknown>): Promise<string> {
    try {
        await p;
    } catch (err) {
        const e = err as { details?: { reason?: string }; status?: number; message?: string };
        return e.details?.reason ?? `${e.status ?? ''} ${e.message ?? ''}`;
    }
    return 'no error';
}

/** A scanner that answers what it is told, reading the whole stream as clamd does. */
function scriptedScanner(answer: () => ScanVerdict, during?: () => Promise<void>): FileScanner {
    return {
        ping: async () => true,
        scan: async (source) => {
            for await (const chunk of source) void chunk;
            if (during) await during();
            return answer();
        },
    };
}

describeFn('files (4.4a)', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let owner: RequestContext;
    let admin: RequestContext;
    let member: RequestContext;
    let system: RequestContext;
    let world: WorkWorld;
    let itemId = '';
    let root = '';
    let storage: LocalFileStorage;
    const saved: Record<string, string | undefined> = {};

    const mk = async (who: string, role: 'OWNER' | 'ADMIN' | 'MEMBER') => {
        const u = await prisma.user.create({ data: { email: `${who}-${TAG}@example.test`, name: who } });
        await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
        return makeRequestContext(role, { tenantId, tenantSlug: TAG, userId: u.id, requestId: `${TAG}-${who}` });
    };

    /** An upload finished with `bytes` staged, on the item unless another parent is named. */
    async function stagedUpload(bytes: Buffer, fileName = 'shot.png', ctx: RequestContext = member, workItemId = itemId) {
        const upload = await reserveUpload(ctx, {
            parent: 'WORK_ITEM',
            workItemId,
            commentId: null,
            pageId: null,
            intakeRequestId: null,
            placement: 'LISTED',
            fileName,
            byteCount: BigInt(bytes.length),
            completed: true,
        });
        await fs.mkdir(path.dirname(stagedUploadPath(upload.id)), { recursive: true });
        await fs.writeFile(stagedUploadPath(upload.id), bytes);
        return upload;
    }

    const fileOf = async (uploadId: string) => {
        const upload = await prisma.fileUpload.findUniqueOrThrow({ where: { id: uploadId } });
        return { upload, file: upload.storedFileId ? await prisma.storedFile.findUnique({ where: { id: upload.storedFileId } }) : null };
    };
    const usage = () => prisma.tenantFileUsage.findUnique({ where: { tenantId } });
    const exists = async (p: string) => fs.stat(p).then(() => true, () => false);

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'isl-files-int-'));
        for (const key of ['STORAGE_PROVIDER', 'FILE_STORAGE_PATH', 'FILE_UPLOAD_STAGING_PATH', 'CLAMAV_HOST']) saved[key] = process.env[key];
        process.env.STORAGE_PROVIDER = 'local';
        process.env.FILE_STORAGE_PATH = path.join(root, 'store');
        process.env.FILE_UPLOAD_STAGING_PATH = path.join(root, 'staging');
        delete process.env.CLAMAV_HOST;
        resetStorageProviders();
        storage = new LocalFileStorage(path.join(root, 'store'));
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        owner = await mk('owner', 'OWNER');
        admin = await mk('admin', 'ADMIN');
        member = await mk('member', 'MEMBER');
        system = await buildTenantSystemJobContext({ tenantId, job: 'file-check' });
        world = await seedWorkWorld(prisma, tenantId, { keyPrefix: 'FIL' });
        itemId = (await seedWorkItem(prisma, tenantId, world, { title: 'Has files', createdByUserId: member.userId, sortKey: 'V' })).id;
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

    describe('the catalogue', () => {
        it('stores the name encrypted and refuses a plaintext one', async () => {
            const upload = await stagedUpload(PNG, 'паспорт-ivan.png');
            const raw = await prisma.$queryRaw<Array<{ fileName: string }>>`SELECT "fileName" FROM "FileUpload" WHERE "id" = ${upload.id}`;
            expect(raw[0]!.fileName).toMatch(/^v2:/);
            expect(upload.fileName).toBe('паспорт-ivan.png');
            await expect(
                prisma.$executeRaw`UPDATE "FileUpload" SET "fileName" = 'plain.png' WHERE "id" = ${upload.id}`,
            ).rejects.toThrow(/FileUpload_file_name_ciphertext/);
        });

        it('refuses a key that is not derived from the row, and a finished check without its columns', async () => {
            const upload = await stagedUpload(PNG);
            expect(await checkUpload(system, upload.id, { scanner: new FakeScanner(), storage })).toBe('CLEAN');
            const { file } = await fileOf(upload.id);
            await expect(prisma.$executeRaw`UPDATE "StoredFile" SET "storageKey" = ${`tenants/${tenantId}/files/2020/01/${file!.id}`} WHERE "id" = ${file!.id}`).rejects.toThrow();
            await expect(prisma.$executeRaw`UPDATE "StoredFile" SET "sha256" = ${'0'.repeat(64)} WHERE "id" = ${file!.id}`).rejects.toThrow(/written once/);
            await expect(prisma.$executeRaw`UPDATE "StoredFile" SET "check" = 'QUARANTINED' WHERE "id" = ${file!.id}`).rejects.toThrow();
            await expect(prisma.$executeRaw`UPDATE "StoredFile" SET "byteCount" = 1 WHERE "id" = ${file!.id}`).rejects.toThrow();
        });

        it('refuses a refused upload naming a file, and a held one naming none', async () => {
            const upload = await stagedUpload(PNG);
            await expect(prisma.$executeRaw`UPDATE "FileUpload" SET "failure" = 'QUARANTINED' WHERE "id" = ${upload.id}`).rejects.toThrow(/FileUpload_failure_or_file/);
            await checkUpload(system, upload.id, { scanner: new FakeScanner(), storage });
            await expect(prisma.$executeRaw`UPDATE "FileUpload" SET "failure" = 'TYPE_REFUSED' WHERE "id" = ${upload.id}`).rejects.toThrow(/FileUpload_failure_or_file/);
        });

        it('records every object of a deleted file, and a purge of the parent cascades to its attachments', async () => {
            const parent = await seedWorkItem(prisma, tenantId, world, { title: 'Purged', createdByUserId: member.userId, sortKey: 'W' });
            const upload = await stagedUpload(PNG, 'a.png', member, parent.id);
            await checkUpload(system, upload.id, { scanner: new FakeScanner(), storage });
            const { file } = await fileOf(upload.id);
            // The item's purge: a hard delete cascading to the attachment.
            await prisma.workItem.delete({ where: { id: parent.id } });
            expect(await prisma.attachment.count({ where: { storedFileId: file!.id } })).toBe(0);
            // A plain delete of a stored file an attachment names is refused (NO ACTION); this one is unattached now.
            await prisma.storedFile.delete({ where: { id: file!.id } });
            const removals = await prisma.storedFileRemoval.findMany({ where: { tenantId, storageKey: file!.storageKey! } });
            expect(removals).toHaveLength(1);
            await prisma.storedFileRemoval.deleteMany({ where: { id: { in: removals.map((r) => r.id) } } });
        });
    });

    describe('the check', () => {
        it('stores a clean file under files/, moves the reservation and audits the attachment', async () => {
            const before = (await usage()) ?? { byteCount: 0n, reservedByteCount: 0n };
            const upload = await stagedUpload(PNG, 'clean.png');
            expect((await usage())!.reservedByteCount).toBe(before.reservedByteCount + BigInt(PNG.length));
            expect(await checkUpload(system, upload.id, { scanner: new FakeScanner(), storage })).toBe('CLEAN');
            const { file } = await fileOf(upload.id);
            expect(file).toMatchObject({ check: 'CLEAN', contentType: 'image/png', checkEngine: 'fake-scanner', nextCheckAt: null });
            expect(file!.storageKey).toBe(`tenants/${tenantId}/files/${file!.createdAt.toISOString().slice(0, 4)}/${file!.createdAt.toISOString().slice(5, 7)}/${file!.id}`);
            expect(await storage.head(file!.storageKey!)).toMatchObject({ byteCount: PNG.length });
            expect(await exists(stagedUploadPath(upload.id))).toBe(false);
            const after = (await usage())!;
            expect(after.reservedByteCount).toBe(before.reservedByteCount);
            expect(after.byteCount).toBe(before.byteCount + BigInt(PNG.length));
            const attachment = await prisma.attachment.findFirstOrThrow({ where: { storedFileId: file!.id } });
            const entry = await prisma.auditLog.findFirstOrThrow({ where: { tenantId, action: 'ATTACHMENT_ADDED', entityId: attachment.id } });
            expect(JSON.stringify(entry)).not.toContain('clean.png');
            expect(JSON.stringify(entry)).not.toContain(file!.sha256!);
        });

        it('quarantines a file the scanner finds, under held/, and marks the upload', async () => {
            const upload = await stagedUpload(Buffer.from(`report ${eicarTestString()}`), 'report.txt');
            expect(await checkUpload(system, upload.id, { scanner: new FakeScanner(), storage })).toBe('QUARANTINED');
            const { upload: after, file } = await fileOf(upload.id);
            expect(file!.check).toBe('QUARANTINED');
            expect(file!.storageKey).toMatch(new RegExp(`^tenants/${tenantId}/held/`));
            expect(after.failure).toBe('QUARANTINED');
            expect(await prisma.auditLog.count({ where: { tenantId, action: 'FILE_QUARANTINED', entityId: file!.id } })).toBe(1);
        });

        it('holds a file the scanner could not check (limits, encryption) at once, without a retry', async () => {
            const upload = await stagedUpload(PNG);
            const scanner = scriptedScanner(() => ({ kind: 'UNCHECKABLE', reason: 'ENCRYPTED', signature: 'Heuristics.Encrypted.Zip', engine: 'ClamAV 1.4.7/1' }));
            expect(await checkUpload(system, upload.id, { scanner, storage })).toBe('UNCHECKED');
            const { file, upload: after } = await fileOf(upload.id);
            expect(file).toMatchObject({ check: 'UNCHECKED', checkAttempts: 0 });
            expect(file!.storageKey).toContain('/held/');
            expect(after.failure).toBe('UNCHECKED');
        });

        it('retries a check that gave no answer, holds it after the last, and leases it meanwhile', async () => {
            const upload = await stagedUpload(PNG);
            const scanner = scriptedScanner(() => ({ kind: 'ERROR', detail: 'timeout' }));
            const retries: Date[] = [];
            let now = new Date();
            for (let i = 0; i < CHECK_RETRY_MINUTES.length; i += 1) {
                expect(await checkUpload(system, upload.id, { scanner, storage, now: () => now, scheduleRetry: async (_id, at) => void retries.push(at) })).toBe('RETRY');
                const { file } = await fileOf(upload.id);
                expect(file).toMatchObject({ check: 'PENDING', checkAttempts: i + 1 });
                expect(file!.nextCheckAt!.getTime() - now.getTime()).toBe(CHECK_RETRY_MINUTES[i]! * 60_000);
                // Before it is due the check is leased to nobody: nothing runs.
                expect(await checkUpload(system, upload.id, { scanner, storage, now: () => now })).toBe('LEASED');
                now = new Date(file!.nextCheckAt!.getTime() + 1);
            }
            expect(retries).toHaveLength(CHECK_RETRY_MINUTES.length);
            expect(await checkUpload(system, upload.id, { scanner, storage, now: () => now })).toBe('UNCHECKED');
            const { file } = await fileOf(upload.id);
            expect(file).toMatchObject({ check: 'UNCHECKED' });
            expect(file!.checkEngine).toMatch(/no answer/);
            expect(file!.sha256).toMatch(/^[0-9a-f]{64}$/);
        });

        it('never marks a file clean without a scanner', async () => {
            const upload = await stagedUpload(PNG);
            expect(await checkUpload(system, upload.id, { scanner: null, storage })).toBe('RETRY');
            expect((await fileOf(upload.id)).file!.check).toBe('PENDING');
        });

        it('refuses an executable named .pdf, deleting the attachment and returning the reservation', async () => {
            const before = (await usage())!;
            const exe = Buffer.concat([Buffer.from('4d5a90000300000004000000ffff0000', 'hex'), Buffer.alloc(400)]);
            const upload = await stagedUpload(exe, 'invoice.pdf');
            expect(await checkUpload(system, upload.id, { scanner: new FakeScanner(), storage })).toBe('TYPE_REFUSED');
            const after = await prisma.fileUpload.findUniqueOrThrow({ where: { id: upload.id } });
            expect(after).toMatchObject({ failure: 'TYPE_REFUSED', storedFileId: null });
            expect((await usage())!).toEqual(expect.objectContaining({ reservedByteCount: before.reservedByteCount, byteCount: before.byteCount }));
            expect(await prisma.auditLog.count({ where: { tenantId, action: 'ATTACHMENT_REMOVED' } })).toBeGreaterThanOrEqual(1);
            expect(await exists(stagedUploadPath(upload.id))).toBe(false);
        });

        it('ends an upload whose parent went before the check as PARENT_GONE', async () => {
            const parent = await seedWorkItem(prisma, tenantId, world, { title: 'Gone', createdByUserId: member.userId, sortKey: 'X' });
            const upload = await stagedUpload(PNG, 'x.png', member, parent.id);
            await prisma.workItem.update({ where: { id: parent.id }, data: { deletedAt: new Date(), deletionId: 'del-x' } });
            const before = (await usage())!;
            expect(await checkUpload(system, upload.id, { scanner: new FakeScanner(), storage })).toBe('PARENT_GONE');
            expect((await prisma.fileUpload.findUniqueOrThrow({ where: { id: upload.id } })).failure).toBe('PARENT_GONE');
            expect((await usage())!.reservedByteCount).toBe(before.reservedByteCount - BigInt(PNG.length));
        });

        it('deletes the object it wrote when the file was purged during the check', async () => {
            const upload = await stagedUpload(PNG);
            let storedFileId = '';
            const scanner = scriptedScanner(
                () => ({ kind: 'CLEAN', engine: 'scripted' }),
                async () => {
                    const row = await prisma.fileUpload.findUniqueOrThrow({ where: { id: upload.id } });
                    storedFileId = row.storedFileId!;
                    await runInTenantContext(system, async (db) => {
                        await FileRepository.deleteAttachmentsOfFile(db, system, storedFileId);
                        await FileRepository.deleteUnattachedFile(db, system, storedFileId);
                    });
                },
            );
            expect(await checkUpload(system, upload.id, { scanner, storage })).toBe('GONE');
            const created = await prisma.storedFile.findUnique({ where: { id: storedFileId } });
            expect(created).toBeNull();
            const listed = await fs.readdir(path.join(root, 'store', 'tenants', tenantId, 'files'), { recursive: true });
            expect(listed.some((f) => String(f).endsWith(storedFileId))).toBe(false);
        });
    });

    describe('the sweep, the purge and the removal', () => {
        it('finds unclaimed finished uploads and PENDING files that are due', async () => {
            const unclaimed = await stagedUpload(PNG);
            await prisma.fileUpload.update({ where: { id: unclaimed.id }, data: { completedAt: new Date(Date.now() - 20 * 60_000) } });
            const pending = await stagedUpload(PNG);
            await checkUpload(system, pending.id, { scanner: null, storage });
            const later = new Date(Date.now() + 2 * 60_000);
            const due = await runWithoutRls({ reason: 'test' }, (db) => FileRepository.checksDue(db, later, new Date(later.getTime() - 10 * 60_000)));
            const ids = due.map((d) => d.uploadId);
            expect(ids).toEqual(expect.arrayContaining([unclaimed.id, pending.id]));
        });

        it('removes held files after 30 days, soft-deleted attachments after the window, then unattached files', async () => {
            const held = await stagedUpload(Buffer.from(`x ${eicarTestString()}`), 'held.txt');
            await checkUpload(system, held.id, { scanner: new FakeScanner(), storage });
            const heldFile = (await fileOf(held.id)).file!;
            const removed = await stagedUpload(PNG, 'removed.png');
            await checkUpload(system, removed.id, { scanner: new FakeScanner(), storage });
            const removedFile = (await fileOf(removed.id)).file!;
            await prisma.attachment.updateMany({ where: { storedFileId: removedFile.id }, data: { deletedAt: new Date(Date.now() - 40 * 86_400_000), deletionId: 'del-r' } });
            const kept = await stagedUpload(PNG, 'kept.png');
            await checkUpload(system, kept.id, { scanner: new FakeScanner(), storage });

            const before = (await usage())!;
            const now = new Date(Date.now() + 31 * 86_400_000);
            const counts = await purgeWorkspaceAttachments(system, now, 30);
            expect(counts.files).toBeGreaterThanOrEqual(2);
            expect(await prisma.storedFile.findUnique({ where: { id: heldFile.id } })).toBeNull();
            expect(await prisma.storedFile.findUnique({ where: { id: removedFile.id } })).toBeNull();
            expect((await fileOf(kept.id)).file!.check).toBe('CLEAN');
            expect((await usage())!.byteCount).toBe(before.byteCount - BigInt(counts.bytes));
            const keys = (await prisma.storedFileRemoval.findMany({ where: { tenantId } })).map((r) => r.storageKey);
            expect(keys).toEqual(expect.arrayContaining([heldFile.storageKey, removedFile.storageKey]));
            const entry = await prisma.auditLog.findFirstOrThrow({ where: { tenantId, action: 'FILES_REMOVED' }, orderBy: { createdAt: 'desc' } });
            expect(JSON.stringify(entry)).not.toContain('removed.png');

            // The drain deletes the objects, then the rows.
            const drained = await drainFileRemovals({ tenantId }, { storageFor: () => storage });
            expect(drained.removed).toBeGreaterThanOrEqual(2);
            expect(await prisma.storedFileRemoval.count({ where: { tenantId } })).toBe(0);
            expect(await storage.head(heldFile.storageKey!)).toBeNull();
            expect(await storage.head(removedFile.storageKey!)).toBeNull();
            expect((await verifyAuditChain(tenantId)).valid).toBe(true);
        });

        it('locks exactly the files nothing names, in id order: never an attached file or an open draft upload (decision 550)', async () => {
            // Attached (live), attached but soft-deleted (its attachment still names it), an orphan (its
            // attachment gone), an open comment draft (the upload names the file) and a held draft (its upload
            // failed, so it names nothing the purge must keep).
            const attached = await stagedUpload(PNG, 'attached.png');
            await checkUpload(system, attached.id, { scanner: new FakeScanner(), storage });
            const softDeleted = await stagedUpload(PNG, 'soft.png');
            await checkUpload(system, softDeleted.id, { scanner: new FakeScanner(), storage });
            const softFile = (await fileOf(softDeleted.id)).file!;
            await prisma.attachment.updateMany({ where: { storedFileId: softFile.id }, data: { deletedAt: new Date(), deletionId: 'del-s' } });
            const orphan = await stagedUpload(PNG, 'orphan.png');
            await checkUpload(system, orphan.id, { scanner: new FakeScanner(), storage });
            const orphanFile = (await fileOf(orphan.id)).file!;
            await prisma.attachment.deleteMany({ where: { storedFileId: orphanFile.id } });
            const draftOf = async (bytes: Buffer, fileName: string) => {
                const upload = await reserveUpload(member, {
                    parent: 'COMMENT',
                    workItemId: itemId,
                    commentId: null,
                    pageId: null,
                    intakeRequestId: null,
                    placement: 'LISTED',
                    fileName,
                    byteCount: BigInt(bytes.length),
                    completed: true,
                });
                await fs.mkdir(path.dirname(stagedUploadPath(upload.id)), { recursive: true });
                await fs.writeFile(stagedUploadPath(upload.id), bytes);
                await checkUpload(system, upload.id, { scanner: new FakeScanner(), storage });
                return (await fileOf(upload.id)).file!;
            };
            const draftFile = await draftOf(PNG, 'draft.png');
            const heldDraftFile = await draftOf(Buffer.from(`x ${eicarTestString()}`), 'held-draft.txt');
            expect(heldDraftFile.check).toBe('QUARANTINED');
            expect(await prisma.attachment.count({ where: { storedFileId: { in: [draftFile.id, heldDraftFile.id] } } })).toBe(0);

            // The reference, read whole by the test client: every file of the workspace no attachment and no
            // open comment draft names, in id order, one page.
            const files = await prisma.storedFile.findMany({ where: { tenantId }, select: { id: true } });
            const named = new Set(
                [
                    ...(await prisma.attachment.findMany({ where: { tenantId }, select: { storedFileId: true } })).map((a) => a.storedFileId),
                    ...(await prisma.fileUpload.findMany({ where: { tenantId, parent: 'COMMENT', commentId: null, failure: null }, select: { storedFileId: true } })).map((u) => u.storedFileId),
                ].filter((id): id is string => id !== null),
            );
            const expected = files
                .map((f) => f.id)
                .filter((id) => !named.has(id))
                .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
                .slice(0, 500);

            const locked = await runInTenantContext(system, (db) => FileRepository.lockUnattachedFilesPage(db, system));
            expect(locked).toEqual(expected);
            expect(locked).toEqual(expect.arrayContaining([orphanFile.id, heldDraftFile.id]));
            for (const kept of [(await fileOf(attached.id)).file!.id, softFile.id, draftFile.id]) expect(locked).not.toContain(kept);

            // The purge removes those and keeps the rest.
            await purgeWorkspaceAttachments(system, new Date(), 30);
            expect(await prisma.storedFile.findUnique({ where: { id: orphanFile.id } })).toBeNull();
            expect(await prisma.storedFile.findUnique({ where: { id: heldDraftFile.id } })).toBeNull();
            for (const kept of [(await fileOf(attached.id)).file!.id, softFile.id, draftFile.id]) {
                expect(await prisma.storedFile.findUnique({ where: { id: kept } })).not.toBeNull();
            }
            expect(await runInTenantContext(system, (db) => FileRepository.lockUnattachedFilesPage(db, system))).toEqual([]);
        });

        it("drains a deleted workspace's rows under its own bypass", async () => {
            const ghost = `ghost${TAG}`;
            const key = `tenants/${ghost}/files/2026/12/obj1`;
            await storage.write(key, Buffer.from('x'), { maxBytes: 10 });
            await prisma.storedFileRemoval.create({ data: { tenantId: ghost, storageKey: key, provider: 'LOCAL' } });
            const result = await drainFileRemovals({}, { storageFor: () => storage });
            expect(result.removed).toBeGreaterThanOrEqual(1);
            expect(await prisma.storedFileRemoval.count({ where: { tenantId: ghost } })).toBe(0);
            expect(await storage.head(key)).toBeNull();
        });

        it('keeps a row whose key names another workspace', async () => {
            await prisma.storedFileRemoval.create({ data: { tenantId, storageKey: `tenants/other${TAG}/files/2026/12/x`, provider: 'LOCAL' } });
            const result = await drainFileRemovals({ tenantId }, { storageFor: () => storage });
            expect(result.kept).toBe(1);
            await prisma.storedFileRemoval.deleteMany({ where: { tenantId } });
        });
    });

    describe('Settings → Files', () => {
        it('reads the ceilings while no row is saved', async () => {
            const data = await getFileSettings(admin);
            expect(data).toMatchObject({ maxFileBytes: null, maxWorkspaceBytes: null, attachmentsOn: true, version: 0 });
            expect(data.effective).toEqual(data.ceilings);
        });

        it('saves limits under the ceiling, refuses the rest, checks the version and audits', async () => {
            expect(await reasonOf(setFileSettings(admin, { maxFileBytes: 200 * 1024 * 1024, maxWorkspaceBytes: null, attachmentsOn: true, intakeEmailAttachments: true }))).toBe('FILE_LIMIT_ABOVE_CEILING');
            expect(await reasonOf(setFileSettings(admin, { maxFileBytes: 50, maxWorkspaceBytes: 10, attachmentsOn: true, intakeEmailAttachments: true }))).toBe('FILE_LIMIT_ABOVE_WORKSPACE_LIMIT');
            const saved = await setFileSettings(admin, { maxFileBytes: 1_000_000, maxWorkspaceBytes: null, attachmentsOn: false, intakeEmailAttachments: true }, 0);
            expect(saved).toMatchObject({ maxFileBytes: 1_000_000, attachmentsOn: false, version: 1 });
            expect(saved.effective.maxFileBytes).toBe(1_000_000);
            expect(await reasonOf(setFileSettings(admin, { maxFileBytes: null, maxWorkspaceBytes: null, attachmentsOn: true, intakeEmailAttachments: true }, 0))).toBe('VERSION_CONFLICT');
            const entry = await prisma.auditLog.findFirstOrThrow({ where: { tenantId, action: 'FILE_SETTINGS_CHANGED' } });
            expect(entry.detailsJson).toMatchObject({ changedFields: expect.arrayContaining(['maxFileBytes', 'attachmentsOn']) });
        });

        it('refuses a lower limit to an upload, and keeps what is stored', async () => {
            expect(await reasonOf(stagedUpload(Buffer.alloc(1_000_001, 1), 'big.bin'))).toBe('FILE_TOO_LARGE');
            await setFileSettings(owner, { maxFileBytes: null, maxWorkspaceBytes: null, attachmentsOn: true, intakeEmailAttachments: true });
        });

        it('is read under admin.view and changed under admin.manage only', async () => {
            expect(await reasonOf(getFileSettings(member))).toMatch(/403/);
            expect(await reasonOf(setFileSettings(member, { maxFileBytes: null, maxWorkspaceBytes: null, attachmentsOn: true, intakeEmailAttachments: true }))).toMatch(/403/);
            const u = await getFileUsage(admin);
            expect(u).toMatchObject({ storageConfigured: true, scannerConfigured: false });
            expect(u.byteCount).toBe(Number((await usage())!.byteCount));
        });
    });

    describe('the key rotation', () => {
        it("re-wraps a file's name and an allowance's reason past the write-once trigger", async () => {
            // A held file allowed by hand (the allowance's own route is 4.4b): the
            // key moves from held/ to files/ in the same write, as the trigger admits.
            const held = await stagedUpload(Buffer.from(`x ${eicarTestString()}`), 'allowed-later.txt');
            await checkUpload(system, held.id, { scanner: new FakeScanner(), storage });
            const heldFile = (await fileOf(held.id)).file!;
            expect(heldFile.check).toBe('QUARANTINED');
            await runInTenantContext(owner, (db) =>
                db.storedFile.update({
                    where: { id: heldFile.id },
                    data: { allowedAt: new Date(), allowedByUserId: owner.userId, allowReason: 'Known test file', storageKey: heldFile.storageKey!.replace('/held/', '/files/') },
                }),
            );
            const pending = await stagedUpload(PNG, 'still-uploading.png');
            const before = await prisma.storedFile.findUniqueOrThrow({ where: { id: heldFile.id } });

            await rotateTenantDek({ tenantId, initiatedByUserId: owner.userId });
            const sweep = await runTenantDekRotation({ tenantId, initiatedByUserId: owner.userId, batchSize: 2 });
            expect(sweep.totalErrors).toBe(0);
            expect(sweep.previousEncryptedDekCleared).toBe(true);
            const rewritten = (model: string, field: string) => sweep.perField.find((f) => f.model === model && f.field === field)?.rewritten ?? 0;
            expect(rewritten('StoredFile', 'fileName')).toBeGreaterThanOrEqual(1);
            expect(rewritten('StoredFile', 'allowReason')).toBe(1);
            expect(rewritten('FileUpload', 'fileName')).toBeGreaterThanOrEqual(1);

            const after = await prisma.storedFile.findUniqueOrThrow({ where: { id: heldFile.id } });
            expect(after.fileName).not.toBe(before.fileName);
            expect(after.allowReason).not.toBe(before.allowReason);
            expect(after.storageKey).toBe(before.storageKey);
            _resetTenantDekCache();
            const read = await runInTenantContext(owner, async (db) => ({
                file: await db.storedFile.findUniqueOrThrow({ where: { id: heldFile.id } }),
                upload: await db.fileUpload.findUniqueOrThrow({ where: { id: pending.id } }),
            }));
            expect(read.file.fileName).toBe('allowed-later.txt');
            expect(read.file.allowReason).toBe('Known test file');
            expect(read.upload.fileName).toBe('still-uploading.png');
        });
    });
});
