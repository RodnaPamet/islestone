/**
 * Files on pages and canvases, "Allow this file" and the re-check (sub-phase
 * 4.4c; docs/porting/maps/4.4.md, "Attachments on items, comments and pages",
 * "Pages and canvases" and "Rules no decision names (4.4c, as built)"; owner
 * decisions 457, 460, 462 and 520), against a real Postgres with the local
 * store in a temporary directory and the in-process scanner:
 *
 *   - a page's upload: the target's own key (pages.edit for the page's files
 *     and images, pages.comment for a comment's draft), audited when refused;
 *     an archived project's page; another page's upload is a 404 through this
 *     page's routes;
 *   - a page's attachments read: listed and embedded apart, the viewer;
 *   - an embedded image: only an image is taken, it is never removed by hand,
 *     and the store path keeps an image node only for the page's own
 *     embedded attachments;
 *   - a page comment's drafts bound by the comment that names them, its files
 *     in the comments read, removed by its author only, gone with the comment;
 *   - reading a page's file under the page's view rule, never through the
 *     items' route and never through another page's;
 *   - the search over a page's file names, and its hits' visibility;
 *   - "Allow this file": an Owner, a person, a reason; the object moves from
 *     held/ to files/, the file is download-only, the reason is stored
 *     encrypted and never audited; once;
 *   - the re-check: a held file found clean becomes available, one still
 *     found stays held with its removal time unchanged, the requester
 *     re-resolved, and what the trigger refuses.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PrismaClient } from '@prisma/client';
import * as Y from 'yjs';

import { processFileRecheck } from '@/app-layer/jobs/files';
import { FileRepository } from '@/app-layer/repositories/FileRepository';
import type { RequestContext } from '@/app-layer/types';
import { assertOwnUpload, cancelUpload, finishUpload, listWorkItemAttachments, readAttachmentContent, readAttachmentFile } from '@/app-layer/usecases/attachment';
import { searchAttachmentNames, searchPageAttachmentNames } from '@/app-layer/usecases/attachment-search';
import { allowHeldFile, recheckHeldFile, requestFileRecheck } from '@/app-layer/usecases/file-allow';
import { checkUpload } from '@/app-layer/usecases/file-check';
import { createPage } from '@/app-layer/usecases/page';
import { listPageAttachments, pageFileReads, pageUploads, removePageAttachment, removePageCommentAttachment, startPageUpload, type PageUploadTarget } from '@/app-layer/usecases/page-attachment';
import { storePageContent } from '@/app-layer/usecases/page-collaboration';
import { addPageComment, deletePageComment, listPageComments } from '@/app-layer/usecases/page-comment';
import { setProjectArchived } from '@/app-layer/usecases/project';
import { verifyAuditChain } from '@/lib/audit';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { stagedUploadPath } from '@/lib/files/config';
import { createDownloadToken } from '@/lib/files/download-token';
import { FakeScanner } from '@/lib/files/fake-scanner';
import type { FileScanner } from '@/lib/files/clamd';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';
import { getStorageByName, resetStorageProviders } from '@/lib/storage';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { availableAttachment, heldAttachment, TINY_PDF, TINY_PNG } from '../helpers/file-fixture';
import { makeRequestContext } from '../helpers/make-context';
import { seedWorkItem, seedWorkWorld, type WorkWorld } from '../helpers/work-fixture';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: jest.fn().mockResolvedValue({ id: 'integration-test-job' }),
}));

const TAG = `pat${Date.now().toString(36)}`;
const REASON = 'A supplier form the scanner misreads.';
const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

/** A page's Yjs state holding the given document (as the collaboration server would hand it to the store path). */
async function yjsStateOf(content: Record<string, unknown>): Promise<Uint8Array> {
    const { replaceDocContent } = await import('@/lib/pages/projection');
    const d = new Y.Doc();
    replaceDocContent(d, content as never);
    return Y.encodeStateAsUpdate(d);
}

async function failureOf(p: Promise<unknown>): Promise<string> {
    try {
        await p;
    } catch (err) {
        const e = err as { details?: { reason?: string }; status?: number; message?: string };
        return `${e.status ?? ''} ${e.details?.reason ?? e.message ?? ''}`.trim();
    }
    return 'no error';
}

async function drain(stream: NodeJS.ReadableStream): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(chunks);
}

/** A scanner that finds everything clean (a signature database that has since learned the file is harmless). */
const CLEAN_SCANNER: FileScanner = {
    ping: async () => true,
    scan: async (source) => {
        for await (const chunk of source) void chunk;
        return { kind: 'CLEAN', engine: 'recheck-test' };
    },
};

describeFn('files on pages, "Allow this file" and the re-check (4.4c)', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let owner: RequestContext;
    let admin: RequestContext;
    let member: RequestContext;
    let other: RequestContext;
    let viewer: RequestContext;
    let world: WorkWorld;
    let pageId = '';
    let root = '';
    const saved: Record<string, string | undefined> = {};

    const mk = async (who: string, role: 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER') => {
        const u = await prisma.user.create({ data: { email: `${who}-${TAG}@example.test`, name: who } });
        await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
        return makeRequestContext(role, { tenantId, tenantSlug: TAG, userId: u.id, requestId: `${TAG}-${who}` });
    };

    /** Start, stage and finish a page upload as the person. */
    async function upload(ctx: RequestContext, bytes: Buffer, fileName: string, target: PageUploadTarget = 'LISTED', onPage = pageId) {
        const row = await startPageUpload(ctx, { pageId: onPage, target, fileName, byteCount: BigInt(bytes.length) });
        await fs.mkdir(path.dirname(stagedUploadPath(row.id)), { recursive: true });
        await fs.writeFile(stagedUploadPath(row.id), bytes);
        const finished = await finishUpload(ctx, row.id);
        return { uploadId: row.id, attachmentId: finished.attachmentId };
    }
    const check = (ctx: RequestContext, uploadId: string) => checkUpload(ctx, uploadId, { scanner: new FakeScanner() });
    const fileOf = (attachmentId: string) => prisma.attachment.findUniqueOrThrow({ where: { id: attachmentId }, include: { storedFile: true } });
    const audits = (action: string) => prisma.auditLog.findMany({ where: { tenantId, action }, orderBy: { createdAt: 'asc' } });

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'isl-page-attach-int-'));
        for (const key of ['STORAGE_PROVIDER', 'FILE_STORAGE_PATH', 'FILE_UPLOAD_STAGING_PATH', 'NEXT_TEST_MODE', 'FILE_CHECK_FAKE_SCANNER', 'CLAMAV_HOST']) saved[key] = process.env[key];
        process.env.STORAGE_PROVIDER = 'local';
        process.env.FILE_STORAGE_PATH = path.join(root, 'store');
        process.env.FILE_UPLOAD_STAGING_PATH = path.join(root, 'staging');
        process.env.NEXT_TEST_MODE = '1';
        process.env.FILE_CHECK_FAKE_SCANNER = '1';
        delete process.env.CLAMAV_HOST;
        resetStorageProviders();
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        owner = await mk('owner', 'OWNER');
        admin = await mk('admin', 'ADMIN');
        member = await mk('member', 'MEMBER');
        other = await mk('other', 'MEMBER');
        viewer = await mk('viewer', 'VIEWER');
        world = await seedWorkWorld(prisma, tenantId, { keyPrefix: 'PAT' });
        pageId = (await createPage(member, { projectId: null, title: 'Site handbook' })).id;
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

    describe("a page's upload", () => {
        it("asks the target's own key and audits the refusal", async () => {
            expect(await failureOf(startPageUpload(viewer, { pageId, target: 'LISTED', fileName: 'a.pdf', byteCount: BigInt(10) }))).toMatch(/^403/);
            expect(await failureOf(startPageUpload(viewer, { pageId, target: 'EMBEDDED', fileName: 'a.png', byteCount: BigInt(10) }))).toMatch(/^403/);
            expect(await failureOf(startPageUpload(viewer, { pageId, target: 'COMMENT', fileName: 'a.pdf', byteCount: BigInt(10) }))).toMatch(/^403/);
            const denied = await prisma.auditLog.findMany({ where: { tenantId, action: 'AUTHZ_DENIED', userId: viewer.userId } });
            expect(denied.length).toBeGreaterThanOrEqual(3);
            expect(JSON.stringify(denied)).toMatch(/ATTACH_NEEDS_EDIT/);
            expect(JSON.stringify(denied)).toMatch(/ATTACH_NEEDS_COMMENT/);
            expect(await failureOf(startPageUpload(member, { pageId, target: 'LISTED', fileName: 'a.pdf', byteCount: BigInt(0) }))).toBe('400 FILE_EMPTY');
            expect(await failureOf(startPageUpload(member, { pageId: 'nopage', target: 'LISTED', fileName: 'a.pdf', byteCount: BigInt(10) }))).toMatch(/^404/);
        });

        it('is reached only through its own page, by its own person', async () => {
            const row = await startPageUpload(member, { pageId, target: 'LISTED', fileName: 'draft.pdf', byteCount: BigInt(TINY_PDF.length) });
            const elsewhere = (await createPage(member, { projectId: null, title: 'Elsewhere' })).id;
            expect((await assertOwnUpload(member, row.id, new Date(), pageUploads(pageId))).id).toBe(row.id);
            // The items' routes, another page's routes and another person: the same 404.
            expect(await failureOf(assertOwnUpload(member, row.id))).toMatch(/^404/);
            expect(await failureOf(assertOwnUpload(member, row.id, new Date(), pageUploads(elsewhere)))).toMatch(/^404/);
            expect(await failureOf(assertOwnUpload(other, row.id, new Date(), pageUploads(pageId)))).toMatch(/^404/);
            expect(await failureOf(cancelUpload(member, row.id))).toMatch(/^404/);
            expect(await cancelUpload(member, row.id, new Date(), pageUploads(pageId))).toEqual({ cancelled: true });
        });

        it("refuses a page of an archived project", async () => {
            const archivedWorld = await seedWorkWorld(prisma, tenantId, { keyPrefix: 'PAZ' });
            const p = await createPage(member, { projectId: archivedWorld.projectId, title: 'Old notes' });
            await setProjectArchived(owner, archivedWorld.projectId, true);
            expect(await failureOf(startPageUpload(member, { pageId: p.id, target: 'LISTED', fileName: 'a.pdf', byteCount: BigInt(10) }))).toBe('409 PROJECT_ARCHIVED');
        });
    });

    describe("a page's attachments", () => {
        let listedId = '';
        let imageId = '';

        it('lists the page\'s own files and its images apart, with the viewer', async () => {
            const listed = await upload(member, TINY_PDF, 'Fire_safety-plan.pdf');
            listedId = listed.attachmentId!;
            const before = await listPageAttachments(member, pageId);
            expect(before.attachments.map((a) => [a.fileName, a.state])).toEqual([['Fire_safety-plan.pdf', 'checking']]);
            expect(await check(member, listed.uploadId)).toBe('CLEAN');

            const image = await upload(member, TINY_PNG, 'photo.png', 'EMBEDDED');
            imageId = image.attachmentId!;
            expect(await check(member, image.uploadId)).toBe('CLEAN');

            const got = await listPageAttachments(member, pageId);
            expect(got.attachments.map((a) => [a.fileName, a.state, a.preview, a.removable])).toEqual([['Fire_safety-plan.pdf', 'available', 'pdf', true]]);
            expect(got.embedded.map((a) => [a.id, a.state, a.preview, a.removable])).toEqual([[imageId, 'available', 'image', false]]);
            expect(got.viewer).toEqual({ attach: true, attachToComment: true });
            const asViewer = await listPageAttachments(viewer, pageId);
            expect(asViewer.viewer).toEqual({ attach: false, attachToComment: false });
            expect(asViewer.attachments.every((a) => !a.removable && !a.allowable)).toBe(true);
            // The page's files are not an item's.
            const item = await seedWorkItem(prisma, tenantId, world, { title: 'Unrelated', createdByUserId: member.userId, sortKey: 'V' });
            expect((await listWorkItemAttachments(member, item.id)).attachments).toEqual([]);
        });

        it('takes only an image as an embedded image', async () => {
            const notImage = await upload(member, TINY_PDF, 'pretends.png', 'EMBEDDED');
            expect(await check(member, notImage.uploadId)).toBe('TYPE_REFUSED');
            expect((await listPageAttachments(member, pageId)).embedded.map((a) => a.id)).toEqual([imageId]);
        });

        it('keeps an image node only for the page\'s own embedded attachments when the page is stored', async () => {
            const foreignPage = (await createPage(member, { projectId: null, title: 'Another page' })).id;
            const foreign = await availableAttachment(member, { pageId: foreignPage, placement: 'EMBEDDED', bytes: TINY_PNG, fileName: 'theirs.png' });
            const state = await yjsStateOf({
                type: 'doc',
                content: [
                    { type: 'image', attrs: { attachmentId: imageId } },
                    { type: 'image', attrs: { attachmentId: foreign.attachmentId } },
                    { type: 'image', attrs: { attachmentId: listedId } },
                    { type: 'image', attrs: { src: 'https://evil.test/x.png' } },
                    { type: 'paragraph', content: [{ type: 'text', text: 'After the pictures' }] },
                ],
            });
            const stored = await storePageContent({ tenantId, pageId, state, auditFor: [member.userId] });
            expect(stored).toMatchObject({ stored: true });
            const content = await runInTenantContext(member, (db) => db.pageContent.findUnique({ where: { pageId } }));
            const json = content!.contentJson ?? '';
            expect(json).toContain(imageId);
            expect(json).not.toContain(foreign.attachmentId);
            expect(json).not.toContain(listedId);
            expect(json).not.toMatch(/evil|src/);
            expect(content!.plainText).toBe('After the pictures');
        });

        it('removes a listed file under pages.edit and never an image by hand', async () => {
            expect(await failureOf(removePageAttachment(viewer, pageId, listedId))).toMatch(/^403/);
            expect(await failureOf(removePageAttachment(member, pageId, imageId))).toBe('409 ATTACHMENT_EMBEDDED');
            const elsewhere = (await createPage(member, { projectId: null, title: 'Not its page' })).id;
            expect(await failureOf(removePageAttachment(member, elsewhere, listedId))).toMatch(/^404/);
            expect(await removePageAttachment(other, pageId, listedId)).toEqual({ removed: true });
            expect((await listPageAttachments(member, pageId)).attachments).toEqual([]);
            expect((await audits('ATTACHMENT_REMOVED')).some((a) => a.entityId === listedId)).toBe(true);
            expect(await failureOf(readAttachmentFile(member, listedId, 'download', new Date(), pageFileReads(pageId)))).toMatch(/^404/);
        });
    });

    describe("a page comment's files", () => {
        it('binds the drafts the comment names, shows them, and keeps them its author\'s', async () => {
            const draft = await upload(member, TINY_PDF, 'minutes.pdf', 'COMMENT');
            expect(draft.attachmentId).toBeNull();
            const others = await upload(other, TINY_PDF, 'not-mine.pdf', 'COMMENT');
            expect(await failureOf(addPageComment(member, pageId, { body: doc('With somebody else\'s file'), uploadIds: [others.uploadId] }))).toMatch(/^400|^404|^409/);
            const comment = await addPageComment(member, pageId, { body: doc('See the minutes'), uploadIds: [draft.uploadId] });
            expect(comment.attachments.map((a) => [a.fileName, a.state])).toEqual([['minutes.pdf', 'checking']]);
            expect(await check(member, draft.uploadId)).toBe('CLEAN');
            const read = await listPageComments(viewer, pageId);
            const mine = read.comments.find((c) => c.id === comment.id)!;
            expect(mine.attachments.map((a) => [a.fileName, a.state, a.removable])).toEqual([['minutes.pdf', 'available', false]]);
            const attachmentId = mine.attachments[0]!.id;
            // The page's own list does not hold a comment's files.
            expect((await listPageAttachments(member, pageId)).attachments.map((a) => a.id)).not.toContain(attachmentId);

            // Its author only, an admin included; the refusal is audited.
            expect(await failureOf(removePageCommentAttachment(admin, pageId, comment.id, attachmentId))).toMatch(/^403/);
            expect(JSON.stringify(await prisma.auditLog.findMany({ where: { tenantId, action: 'AUTHZ_DENIED', userId: admin.userId } }))).toMatch(/COMMENT_FILES_AUTHOR_ONLY/);
            expect(await failureOf(removePageCommentAttachment(viewer, pageId, comment.id, attachmentId))).toMatch(/^403/);
            const again = await upload(member, TINY_PDF, 'agenda.pdf', 'COMMENT');
            const second = await addPageComment(member, pageId, { body: doc('And the agenda'), uploadIds: [again.uploadId] });
            expect(await removePageCommentAttachment(member, pageId, second.id, second.attachments[0]!.id)).toEqual({ removed: true });

            // A reader of the page reads the comment's file; deleting the comment takes its files with it.
            expect((await readAttachmentFile(viewer, attachmentId, 'preview', new Date(), pageFileReads(pageId))).kind).toBe('stream');
            await deletePageComment(member, pageId, comment.id);
            expect(await failureOf(readAttachmentFile(viewer, attachmentId, 'preview', new Date(), pageFileReads(pageId)))).toMatch(/^404/);
            expect((await fileOf(attachmentId)).deletedAt).not.toBeNull();
        });
    });

    describe("reading a page's file", () => {
        it("follows the page's view rule, through the page's own route only", async () => {
            const file = await availableAttachment(member, { pageId, fileName: 'Lift_inspection.pdf' });
            const elsewhere = (await createPage(member, { projectId: null, title: 'A different page' })).id;
            const read = await readAttachmentFile(viewer, file.attachmentId, 'preview', new Date(), pageFileReads(pageId));
            expect(read.kind).toBe('stream');
            if (read.kind === 'stream') expect((await drain(read.body)).equals(TINY_PDF)).toBe(true);
            // Not through the items' route, and not through another page's.
            expect(await failureOf(readAttachmentFile(viewer, file.attachmentId, 'preview'))).toMatch(/^404/);
            expect(await failureOf(readAttachmentFile(viewer, file.attachmentId, 'preview', new Date(), pageFileReads(elsewhere)))).toMatch(/^404/);

            const download = await readAttachmentFile(viewer, file.attachmentId, 'download', new Date(), pageFileReads(pageId));
            expect(download.kind).toBe('redirect');
            if (download.kind === 'redirect') expect(download.url).toContain(`/pages/${pageId}/files/${file.attachmentId}/content?token=`);
            const token = createDownloadToken({ tenantId, attachmentId: file.attachmentId, userId: viewer.userId });
            const content = await readAttachmentContent(viewer, file.attachmentId, token, new Date(), pageFileReads(pageId));
            expect(content.kind).toBe('stream');
            // Another person's token, and the items' token route, are refused.
            expect(await failureOf(readAttachmentContent(member, file.attachmentId, token, new Date(), pageFileReads(pageId)))).toMatch(/^403|^404/);
            expect(await failureOf(readAttachmentContent(viewer, file.attachmentId, token))).toMatch(/^404/);
            expect((await audits('FILE_DOWNLOADED')).some((a) => a.entityId === file.attachmentId)).toBe(true);
        });
    });

    describe('the search over page file names', () => {
        it("finds a page by its file's name, never an item, and only what the caller sees", async () => {
            await availableAttachment(member, { pageId, fileName: 'Zebra_crossing-survey.pdf' });
            const hits = await searchPageAttachmentNames(viewer, 'zebra crossing');
            expect(hits.hits.map((h) => [h.id, h.matchedIn])).toEqual([[pageId, 'attachment']]);
            // The items' search does not answer a page's file, and the reverse.
            expect((await searchAttachmentNames(viewer, 'zebra crossing')).hits).toEqual([]);
            const item = await seedWorkItem(prisma, tenantId, world, { title: 'Bridge', createdByUserId: member.userId, sortKey: 'W' });
            await availableAttachment(member, { workItemId: item.id, fileName: 'Okapi_fence.pdf' });
            expect((await searchPageAttachmentNames(viewer, 'okapi')).hits).toEqual([]);
            // A guest holds no key: nothing.
            const guest = makeRequestContext('GUEST', { tenantId, tenantSlug: TAG, userId: viewer.userId, requestId: `${TAG}-guest` });
            expect(await failureOf(searchPageAttachmentNames(guest, 'zebra crossing'))).toMatch(/^403/);
        });
    });

    describe('"Allow this file"', () => {
        it("is an Owner's act with a reason: the file becomes available, download only, and says it was allowed", async () => {
            const held = await heldAttachment(member, { pageId, fileName: 'supplier-form.txt' });
            const scope = pageFileReads(pageId);
            const before = await fileOf(held.attachmentId);
            expect(before.storedFile.check).toBe('QUARANTINED');
            expect(before.storedFile.storageKey).toContain('/held/');
            const row = (await listPageAttachments(owner, pageId)).attachments.find((a) => a.id === held.attachmentId)!;
            expect([row.state, row.held, row.allowable, row.recheckable]).toEqual(['held', 'quarantined', true, true]);
            const asAdmin = (await listPageAttachments(admin, pageId)).attachments.find((a) => a.id === held.attachmentId)!;
            expect([asAdmin.allowable, asAdmin.recheckable]).toEqual([false, true]);
            expect(await failureOf(readAttachmentFile(owner, held.attachmentId, 'download', new Date(), scope))).toMatch(/^403/);

            expect(await failureOf(allowHeldFile(admin, held.attachmentId, { reason: REASON }, { scope }))).toMatch(/^403/);
            expect(await failureOf(allowHeldFile(member, held.attachmentId, { reason: REASON }, { scope }))).toMatch(/^403/);
            expect(JSON.stringify(await prisma.auditLog.findMany({ where: { tenantId, action: 'AUTHZ_DENIED', userId: { in: [admin.userId, member.userId] } } }))).toMatch(/ALLOW_NEEDS_OWNER/);
            expect(await failureOf(allowHeldFile(owner, held.attachmentId, { reason: 'too short' }, { scope }))).toBe('400 ALLOW_REASON');
            const key = makeRequestContext('OWNER', { tenantId, tenantSlug: TAG, userId: owner.userId, requestId: `${TAG}-key`, apiKeyId: 'key_1' });
            expect(await failureOf(allowHeldFile(key, held.attachmentId, { reason: REASON }, { scope }))).toMatch(/^403/);
            // Through the items' route a page's file is not found.
            expect(await failureOf(allowHeldFile(owner, held.attachmentId, { reason: REASON }))).toMatch(/^404/);

            expect(await allowHeldFile(owner, held.attachmentId, { reason: `<b>${REASON}</b>` }, { scope })).toEqual({ allowed: true });
            const after = await fileOf(held.attachmentId);
            expect(after.storedFile.check).toBe('QUARANTINED');
            expect(after.storedFile.allowedByUserId).toBe(owner.userId);
            expect(after.storedFile.allowedAt).not.toBeNull();
            expect(after.storedFile.storageKey).toBe(before.storedFile.storageKey!.replace('/held/', '/files/'));
            // The reason is stored as ciphertext, sanitised; the object moved.
            expect(after.storedFile.allowReason).toMatch(/^v[12]:/);
            const plain = await runInTenantContext(owner, (db) => db.storedFile.findUnique({ where: { id: held.storedFileId }, select: { allowReason: true } }));
            expect(plain!.allowReason).toBe(REASON);
            const store = getStorageByName('local');
            expect(await store.head(after.storedFile.storageKey!)).not.toBeNull();
            expect(await store.head(before.storedFile.storageKey!)).toBeNull();

            const allowed = (await listPageAttachments(viewer, pageId)).attachments.find((a) => a.id === held.attachmentId)!;
            expect([allowed.state, allowed.allowed, allowed.preview, allowed.thumbnail, allowed.allowable, allowed.recheckable]).toEqual(['available', true, null, false, false, false]);
            expect((await readAttachmentFile(viewer, held.attachmentId, 'download', new Date(), scope)).kind).toBe('redirect');
            expect(await failureOf(readAttachmentFile(viewer, held.attachmentId, 'preview', new Date(), scope))).toMatch(/^404/);

            const entries = await audits('FILE_ALLOWED');
            expect(entries).toHaveLength(1);
            expect(JSON.stringify(entries[0])).not.toContain('supplier form');
            expect(JSON.stringify(entries[0])).toContain('"reasonLength"');
            // Once: a second allowance, and a re-check of an allowed file, are refused.
            expect(await failureOf(allowHeldFile(owner, held.attachmentId, { reason: REASON }, { scope }))).toBe('409 FILE_NOT_HELD');
            expect(await failureOf(requestFileRecheck(member, held.attachmentId, { scope, enqueueRecheck: async () => undefined }))).toBe('409 FILE_NOT_HELD');
            // An allowed file stays as it is for every later writer: the trigger refuses taking the allowance back.
            await expect(prisma.$executeRaw`UPDATE "StoredFile" SET "allowedAt" = NULL, "allowedByUserId" = NULL, "allowReason" = NULL WHERE "id" = ${held.storedFileId}`).rejects.toThrow();
        });

        it("allows an item's held file through the items' route, and not a file that is not held", async () => {
            const item = await seedWorkItem(prisma, tenantId, world, { title: 'Held on an item', createdByUserId: member.userId, sortKey: 'X' });
            const held = await heldAttachment(member, { workItemId: item.id });
            const clean = await availableAttachment(member, { workItemId: item.id });
            expect(await failureOf(allowHeldFile(owner, clean.attachmentId, { reason: REASON }))).toBe('409 FILE_NOT_HELD');
            expect(await allowHeldFile(owner, held.attachmentId, { reason: REASON })).toEqual({ allowed: true });
            const row = (await listWorkItemAttachments(member, item.id)).attachments.find((a) => a.id === held.attachmentId)!;
            expect([row.state, row.allowed]).toEqual(['available', true]);
        });
    });

    describe('the re-check', () => {
        it('is asked by anyone who sees the file, once queued per file and hour', async () => {
            const held = await heldAttachment(member, { pageId, fileName: 'again.txt' });
            const scope = pageFileReads(pageId);
            const queued: Array<{ storedFileId: string; hour: number }> = [];
            const at = new Date('2027-01-13T10:20:00Z');
            for (const minute of [20, 50]) {
                const now = new Date(at.getTime() + (minute - 20) * 60_000);
                expect(await requestFileRecheck(viewer, held.attachmentId, { scope, enqueueRecheck: async (p) => void queued.push(p), now: () => now })).toEqual({ queued: true });
            }
            expect(queued.map((q) => q.storedFileId)).toEqual([held.storedFileId, held.storedFileId]);
            expect(queued[0]!.hour).toBe(Date.parse('2027-01-13T10:00:00Z'));
            expect(queued[1]!.hour).toBe(queued[0]!.hour);
            expect((await audits('FILE_RECHECK_REQUESTED')).filter((a) => a.entityId === held.storedFileId)).toHaveLength(2);
            const guest = makeRequestContext('GUEST', { tenantId, tenantSlug: TAG, userId: viewer.userId, requestId: `${TAG}-guest2` });
            expect(await failureOf(requestFileRecheck(guest, held.attachmentId, { scope, enqueueRecheck: async () => undefined }))).toMatch(/^403/);
        });

        it('leaves a file the scanner still finds held, its removal time unchanged', async () => {
            const held = await heldAttachment(member, { pageId, fileName: 'still.txt' });
            const before = await fileOf(held.attachmentId);
            expect(await recheckHeldFile(viewer, held.attachmentId, () => pageFileReads(pageId), { scanner: new FakeScanner() })).toBe('UNCHANGED');
            const after = await fileOf(held.attachmentId);
            expect(after.storedFile.check).toBe('QUARANTINED');
            expect(after.storedFile.checkedAt).toEqual(before.storedFile.checkedAt);
            expect(after.storedFile.storageKey).toBe(before.storedFile.storageKey);
        });

        it('makes a file found clean available, with its previews queued, and tells nothing else', async () => {
            const held = await heldAttachment(member, { pageId, fileName: 'cleared.txt' });
            const before = await fileOf(held.attachmentId);
            const cleaned: string[] = [];
            expect(await recheckHeldFile(viewer, held.attachmentId, () => pageFileReads(pageId), { scanner: CLEAN_SCANNER, afterClean: async (id) => void cleaned.push(id) })).toBe('CLEAN');
            const after = await fileOf(held.attachmentId);
            expect(after.storedFile.check).toBe('CLEAN');
            expect(after.storedFile.checkEngine).toBe('recheck-test');
            expect(after.storedFile.storageKey).toBe(before.storedFile.storageKey!.replace('/held/', '/files/'));
            expect(after.storedFile.sha256).toBe(before.storedFile.sha256);
            expect(after.storedFile.allowedAt).toBeNull();
            expect(cleaned).toEqual([held.storedFileId]);
            const store = getStorageByName('local');
            expect(await store.head(after.storedFile.storageKey!)).not.toBeNull();
            expect(await store.head(before.storedFile.storageKey!)).toBeNull();
            const row = (await listPageAttachments(viewer, pageId)).attachments.find((a) => a.id === held.attachmentId)!;
            expect([row.state, row.allowed, row.recheckable]).toEqual(['available', false, false]);
            expect((await audits('FILE_RECHECKED')).filter((a) => a.entityId === held.storedFileId).map((a) => (a.detailsJson as { toStatus?: string }).toStatus)).toEqual(['CLEAN']);
            // A second run finds nothing held.
            expect(await recheckHeldFile(viewer, held.attachmentId, () => pageFileReads(pageId), { scanner: CLEAN_SCANNER })).toBe('NOT_HELD');
        });

        it('refuses bytes that are not the bytes that were checked, and a scanner that does not answer', async () => {
            const held = await heldAttachment(member, { pageId, fileName: 'swapped.txt' });
            const key = (await fileOf(held.attachmentId)).storedFile.storageKey!;
            const noAnswer: FileScanner = { ping: async () => false, scan: async (s) => { for await (const c of s) void c; return { kind: 'ERROR', detail: 'unreachable' }; } };
            expect(await recheckHeldFile(viewer, held.attachmentId, () => pageFileReads(pageId), { scanner: noAnswer })).toBe('NO_ANSWER');
            expect(await recheckHeldFile(viewer, held.attachmentId, () => pageFileReads(pageId), { scanner: null })).toBe('NO_SCANNER');
            await getStorageByName('local').write(key, Buffer.from('other bytes, the same length would not help'), { contentType: 'text/plain', maxBytes: 1024 });
            expect(await recheckHeldFile(viewer, held.attachmentId, () => pageFileReads(pageId), { scanner: CLEAN_SCANNER })).toBe('MISMATCH');
            expect((await fileOf(held.attachmentId)).storedFile.check).toBe('QUARANTINED');
        });

        it('runs as the person who asked, re-resolved: a removed member changes nothing', async () => {
            const held = await heldAttachment(member, { pageId, fileName: 'asked.txt' });
            const leaver = await mk('leaver', 'MEMBER');
            await prisma.tenantMembership.delete({ where: { tenantId_userId: { tenantId, userId: leaver.userId } } });
            expect(await processFileRecheck({ tenantId, storedFileId: held.storedFileId, attachmentId: held.attachmentId, requestedByUserId: leaver.userId })).toBe('REFUSED');
            // The in-process scanner still names the test file: asked by a member, the job answers and nothing moves.
            expect(await processFileRecheck({ tenantId, storedFileId: held.storedFileId, attachmentId: held.attachmentId, requestedByUserId: viewer.userId })).toBe('UNCHANGED');
            expect((await fileOf(held.attachmentId)).storedFile.check).toBe('QUARANTINED');
        });

        it('lets the database refuse what no re-check may write', async () => {
            const held = await heldAttachment(member, { pageId, fileName: 'frozen.txt' });
            const clean = await availableAttachment(member, { pageId, fileName: 'fine.pdf' });
            // A clean file never goes back to held, and a held file's bytes never change.
            await expect(prisma.$executeRaw`UPDATE "StoredFile" SET "check" = 'QUARANTINED' WHERE "id" = ${clean.storedFileId}`).rejects.toThrow();
            await expect(prisma.$executeRaw`UPDATE "StoredFile" SET "sha256" = 'x' WHERE "id" = ${held.storedFileId}`).rejects.toThrow();
            await expect(prisma.$executeRaw`UPDATE "StoredFile" SET "byteCount" = 1 WHERE "id" = ${held.storedFileId}`).rejects.toThrow();
            expect(await runInTenantContext(member, (db) => FileRepository.findFile(db, member, held.storedFileId))).toMatchObject({ check: 'QUARANTINED' });
        });
    });

    it('leaves a verifiable audit chain', async () => {
        expect((await verifyAuditChain(tenantId)).valid).toBe(true);
    });
});
