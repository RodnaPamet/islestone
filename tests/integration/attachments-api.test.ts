/**
 * Attachments on items and comments (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "The upload path", "Downloads and previews", "Attachments on items, comments
 * and pages", "Search over file names", H4's "Limits" and "Signed URLs
 * expire"; owner decisions 452, 453, 456, 458 to 461), against a real Postgres
 * with the local store in a temporary directory and the in-process scanner:
 *
 *   - starting an upload: the keys, an empty file, the per-file and workspace
 *     limits (the reservation under the counter), the workspace's switch, an
 *     archived project; a stopped upload returns its reservation; another
 *     member's upload is a 404;
 *   - an item's upload finished: attached at once as "checking", available
 *     after the check, with a preview; the section's viewer;
 *   - a comment's drafts: bound by the comment that names them, only the
 *     author's own finished ones, once;
 *   - removing: an item's file (`work_items.edit`), a comment's by its author
 *     only (audited refusal), a marked answer's locked; the name's vector goes
 *     with it;
 *   - reading: a download redirects to the token route and is audited, the
 *     token is the person's and expires, a preview streams, a pending file is
 *     409 and a held one 403, a removed one 404;
 *   - the file-name search over what remains;
 *   - the list's paperclip count (owner decision 517) in every list read.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PrismaClient } from '@prisma/client';

import type { RequestContext } from '@/app-layer/types';
import {
    assertOwnUpload,
    cancelUpload,
    finishUpload,
    listWorkItemAttachments,
    readAttachmentContent,
    readAttachmentFile,
    removeAttachment,
    removeCommentAttachment,
    startUpload,
} from '@/app-layer/usecases/attachment';
import { searchAttachmentNames } from '@/app-layer/usecases/attachment-search';
import { checkUpload } from '@/app-layer/usecases/file-check';
import { setFileSettings } from '@/app-layer/usecases/file-settings';
import { listWorkItems } from '@/app-layer/usecases/work-item';
import { addComment, listComments } from '@/app-layer/usecases/work-item-collab';
import { getWorkItemRows } from '@/app-layer/usecases/work-item-rows';
import { verifyAuditChain } from '@/lib/audit';
import { stagedUploadPath } from '@/lib/files/config';
import { createDownloadToken } from '@/lib/files/download-token';
import { FakeScanner, eicarTestString } from '@/lib/files/fake-scanner';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';
import { resetStorageProviders } from '@/lib/storage';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { TINY_PDF } from '../helpers/file-fixture';
import { makeRequestContext } from '../helpers/make-context';
import { seedWorkItem, seedWorkWorld, type WorkWorld } from '../helpers/work-fixture';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: jest.fn().mockResolvedValue({ id: 'integration-test-job' }),
}));

const TAG = `att${Date.now().toString(36)}`;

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

describeFn('attachments on items and comments (4.4b)', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let owner: RequestContext;
    let member: RequestContext;
    let other: RequestContext;
    let viewer: RequestContext;
    let world: WorkWorld;
    let itemId = '';
    let root = '';
    const saved: Record<string, string | undefined> = {};

    const mk = async (who: string, role: 'OWNER' | 'MEMBER' | 'VIEWER') => {
        const u = await prisma.user.create({ data: { email: `${who}-${TAG}@example.test`, name: who } });
        await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
        return makeRequestContext(role, { tenantId, tenantSlug: TAG, userId: u.id, requestId: `${TAG}-${who}` });
    };

    /** Start, stage and finish an upload as the person; a comment's draft when `parent` says so. */
    async function upload(ctx: RequestContext, bytes: Buffer, fileName: string, parent: 'WORK_ITEM' | 'COMMENT' = 'WORK_ITEM', workItemId = itemId) {
        const row = await startUpload(ctx, { parent, workItemId, fileName, byteCount: BigInt(bytes.length) });
        await fs.mkdir(path.dirname(stagedUploadPath(row.id)), { recursive: true });
        await fs.writeFile(stagedUploadPath(row.id), bytes);
        const finished = await finishUpload(ctx, row.id);
        return { uploadId: row.id, attachmentId: finished.attachmentId };
    }

    const usage = async () => Number((await prisma.tenantFileUsage.findUnique({ where: { tenantId } }))?.reservedByteCount ?? 0);
    const vectorOf = (attachmentId: string) => prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM "AttachmentSearchVector" WHERE "attachmentId" = ${attachmentId}`;

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'isl-attach-int-'));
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
        member = await mk('member', 'MEMBER');
        other = await mk('other', 'MEMBER');
        viewer = await mk('viewer', 'VIEWER');
        world = await seedWorkWorld(prisma, tenantId, { keyPrefix: 'ATT' });
        itemId = (await seedWorkItem(prisma, tenantId, world, { title: 'Roof survey', createdByUserId: member.userId, sortKey: 'V' })).id;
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

    describe('starting an upload', () => {
        it('refuses a viewer (audited), an empty file and a project that is archived', async () => {
            const before = await prisma.auditLog.count({ where: { tenantId, action: 'AUTHZ_DENIED' } });
            expect(await failureOf(startUpload(viewer, { parent: 'WORK_ITEM', workItemId: itemId, fileName: 'a.pdf', byteCount: BigInt(10) }))).toMatch(/^403/);
            expect(await prisma.auditLog.count({ where: { tenantId, action: 'AUTHZ_DENIED' } })).toBe(before + 1);
            expect(await failureOf(startUpload(member, { parent: 'WORK_ITEM', workItemId: itemId, fileName: 'a.pdf', byteCount: BigInt(0) }))).toBe('400 FILE_EMPTY');

            const archivedWorld = await seedWorkWorld(prisma, tenantId, { keyPrefix: 'ARC' });
            const archivedItem = await seedWorkItem(prisma, tenantId, archivedWorld, { title: 'old', createdByUserId: member.userId, sortKey: 'V' });
            await prisma.project.update({ where: { id: archivedWorld.projectId }, data: { archivedAt: new Date() } });
            expect(await failureOf(startUpload(member, { parent: 'WORK_ITEM', workItemId: archivedItem.id, fileName: 'a.pdf', byteCount: BigInt(10) }))).toMatch(/PROJECT_ARCHIVED/);
        });

        it('refuses past the per-file and the workspace limits, and while attachments are off', async () => {
            const settings = await setFileSettings(owner, { maxFileBytes: 1_000, maxWorkspaceBytes: 2_000, attachmentsOn: true, intakeEmailAttachments: true });
            try {
                expect(await failureOf(startUpload(member, { parent: 'WORK_ITEM', workItemId: itemId, fileName: 'big.pdf', byteCount: BigInt(1_001) }))).toBe('413 FILE_TOO_LARGE');
                const start = await usage();
                const first = await startUpload(member, { parent: 'WORK_ITEM', workItemId: itemId, fileName: 'one.pdf', byteCount: BigInt(1_000) });
                const second = await startUpload(member, { parent: 'WORK_ITEM', workItemId: itemId, fileName: 'two.pdf', byteCount: BigInt(1_000) });
                expect(await usage()).toBe(start + 2_000);
                // The workspace's total is reserved: a third is refused.
                expect(await failureOf(startUpload(member, { parent: 'WORK_ITEM', workItemId: itemId, fileName: 'three.pdf', byteCount: BigInt(1) }))).toBe('413 FILE_LIMIT_REACHED');
                // Stopping an unfinished upload returns its reservation; another member cannot stop or continue it.
                expect(await failureOf(assertOwnUpload(other, first.id))).toMatch(/^404/);
                expect(await failureOf(cancelUpload(other, first.id))).toMatch(/^404/);
                expect(await cancelUpload(member, first.id)).toEqual({ cancelled: true });
                expect(await cancelUpload(member, second.id)).toEqual({ cancelled: true });
                expect(await usage()).toBe(start);

                await setFileSettings(owner, { maxFileBytes: null, maxWorkspaceBytes: null, attachmentsOn: false, intakeEmailAttachments: true }, settings.version);
                expect(await failureOf(startUpload(member, { parent: 'WORK_ITEM', workItemId: itemId, fileName: 'a.pdf', byteCount: BigInt(10) }))).toBe('409 ATTACHMENTS_OFF');
                const list = await listWorkItemAttachments(member, itemId);
                expect(list.viewer).toEqual({ attach: false, attachToComment: false });
            } finally {
                const now = await prisma.tenantFileSettings.findUnique({ where: { tenantId } });
                await setFileSettings(owner, { maxFileBytes: null, maxWorkspaceBytes: null, attachmentsOn: true, intakeEmailAttachments: true }, now?.version);
            }
        });
    });

    describe("an item's files", () => {
        it('is attached as checking when it finishes, available after the check, and listed with what the caller may do', async () => {
            const { uploadId, attachmentId } = await upload(member, TINY_PDF, 'Отчет_договор Q3.pdf');
            expect(attachmentId).not.toBeNull();
            let list = await listWorkItemAttachments(member, itemId);
            const pending = list.attachments.find((a) => a.id === attachmentId)!;
            expect(pending).toMatchObject({ fileName: 'Отчет_договор Q3.pdf', state: 'checking', contentType: null, preview: null, removable: true, commentId: null });
            expect(list.viewer).toEqual({ attach: true, attachToComment: true });
            // Pending: the name is shown, the bytes are not served.
            expect(await failureOf(readAttachmentFile(member, attachmentId!, 'download'))).toBe('409 FILE_CHECKING');

            expect(await checkUpload(member, uploadId, { scanner: new FakeScanner() })).toBe('CLEAN');
            list = await listWorkItemAttachments(member, itemId);
            expect(list.attachments.find((a) => a.id === attachmentId)).toMatchObject({ state: 'available', contentType: 'application/pdf', preview: 'pdf', thumbnail: false });

            // A viewer reads the list and may neither attach nor remove.
            const asViewer = await listWorkItemAttachments(viewer, itemId);
            expect(asViewer.viewer).toEqual({ attach: false, attachToComment: false });
            expect(asViewer.attachments.every((a) => !a.removable)).toBe(true);
        });

        it('serves a download through the token route, audited, and the token is the person\'s for five minutes', async () => {
            const { uploadId, attachmentId } = await upload(member, TINY_PDF, 'plan.pdf');
            await checkUpload(member, uploadId, { scanner: new FakeScanner() });
            const before = await prisma.auditLog.count({ where: { tenantId, action: 'FILE_DOWNLOADED' } });
            const read = await readAttachmentFile(other, attachmentId!, 'download');
            expect(read.kind).toBe('redirect');
            const url = new URL((read as { url: string }).url, 'http://localhost');
            expect(url.pathname).toBe(`/api/t/${TAG}/files/${attachmentId}/content`);
            expect(await prisma.auditLog.count({ where: { tenantId, action: 'FILE_DOWNLOADED' } })).toBe(before + 1);

            const token = url.searchParams.get('token')!;
            const content = await readAttachmentContent(other, attachmentId!, token);
            expect(content).toMatchObject({ kind: 'stream', disposition: 'attachment', fileName: 'plan.pdf' });
            expect(await drain((content as { body: NodeJS.ReadableStream }).body)).toEqual(TINY_PDF);
            // Another person, or the same after five minutes, is refused.
            expect(await failureOf(readAttachmentContent(member, attachmentId!, token))).toMatch(/^403/);
            const stale = createDownloadToken({ tenantId, attachmentId: attachmentId!, userId: other.userId }, new Date(Date.now() - 301_000));
            expect(await failureOf(readAttachmentContent(other, attachmentId!, stale))).toMatch(/^403/);

            // The preview streams the PDF; a PDF has no thumbnail.
            const preview = await readAttachmentFile(viewer, attachmentId!, 'preview');
            expect(preview).toMatchObject({ kind: 'stream', contentType: 'application/pdf', disposition: 'inline' });
            await drain((preview as { body: NodeJS.ReadableStream }).body);
            expect(await failureOf(readAttachmentFile(viewer, attachmentId!, 'thumbnail'))).toBe('409 PREVIEW_NOT_READY');
        });

        it('never serves a held file', async () => {
            const { uploadId, attachmentId } = await upload(member, Buffer.from(eicarTestString(), 'latin1'), 'invoice.txt');
            expect(await checkUpload(member, uploadId, { scanner: new FakeScanner() })).toBe('QUARANTINED');
            const list = await listWorkItemAttachments(member, itemId);
            expect(list.attachments.find((a) => a.id === attachmentId)).toMatchObject({ state: 'held', held: 'quarantined', preview: null });
            expect(await failureOf(readAttachmentFile(owner, attachmentId!, 'download'))).toBe('403 FILE_HELD');
            expect(await failureOf(readAttachmentFile(owner, attachmentId!, 'preview'))).toBe('403 FILE_HELD');
        });

        it('is removed under work_items.edit, with its name\'s vector, and is then a 404 to read', async () => {
            const { uploadId, attachmentId } = await upload(member, TINY_PDF, 'zebra crossing.pdf');
            await checkUpload(member, uploadId, { scanner: new FakeScanner() });
            expect(Number((await vectorOf(attachmentId!))[0]!.n)).toBe(1);
            const found = await searchAttachmentNames(viewer, 'zebra');
            expect(found.hits.map((h) => [h.id, h.matchedIn])).toEqual([[itemId, 'attachment']]);

            expect(await failureOf(removeAttachment(viewer, itemId, attachmentId!))).toMatch(/^403/);
            expect(await removeAttachment(other, itemId, attachmentId!)).toEqual({ removed: true });
            expect(Number((await vectorOf(attachmentId!))[0]!.n)).toBe(0);
            expect((await searchAttachmentNames(viewer, 'zebra')).hits).toEqual([]);
            expect((await listWorkItemAttachments(member, itemId)).attachments.some((a) => a.id === attachmentId)).toBe(false);
            expect(await failureOf(readAttachmentFile(member, attachmentId!, 'download'))).toMatch(/^404/);
            expect(await failureOf(removeAttachment(other, itemId, attachmentId!))).toMatch(/^404/);
        });
    });

    describe("a comment's files", () => {
        it('binds the author\'s own finished drafts when the comment is posted, once', async () => {
            const a = await upload(member, TINY_PDF, 'sketch.pdf', 'COMMENT');
            const b = await upload(member, TINY_PDF, 'photo-notes.pdf', 'COMMENT');
            expect(a.attachmentId).toBeNull();
            // Another member's draft, or a draft still uploading, is refused whole.
            const theirs = await upload(other, TINY_PDF, 'theirs.pdf', 'COMMENT');
            expect(await failureOf(addComment(member, itemId, { body: 'with someone else\'s', uploadIds: [a.uploadId, theirs.uploadId] }))).toBe('400 UPLOADS_NOT_READY');

            const comment = await addComment(member, itemId, { body: 'Two files', uploadIds: [a.uploadId, b.uploadId] });
            expect(comment.attachments.map((x) => x.fileName).sort()).toEqual(['photo-notes.pdf', 'sketch.pdf']);
            expect(await failureOf(addComment(member, itemId, { body: 'again', uploadIds: [a.uploadId] }))).toBe('400 UPLOADS_NOT_READY');

            // The comments read carries them, removable by the author alone; the item's own list does not.
            const listed = await listComments(other, itemId);
            const row = listed.items.find((c) => c.id === comment.id)!;
            expect(row.attachments.map((x) => x.removable)).toEqual([false, false]);
            expect((await listWorkItemAttachments(member, itemId)).attachments.some((x) => x.commentId === comment.id)).toBe(false);

            const target = comment.attachments[0]!;
            const before = await prisma.auditLog.count({ where: { tenantId, action: 'AUTHZ_DENIED' } });
            expect(await failureOf(removeCommentAttachment(other, itemId, comment.id, target.id))).toMatch(/^403/);
            expect(await prisma.auditLog.count({ where: { tenantId, action: 'AUTHZ_DENIED' } })).toBe(before + 1);

            // A marked answer's files are locked as its text is.
            await prisma.workItem.update({ where: { id: itemId }, data: { answerCommentId: comment.id } });
            expect(await failureOf(removeCommentAttachment(member, itemId, comment.id, target.id))).toBe('409 ANSWER_LOCKED');
            await prisma.workItem.update({ where: { id: itemId }, data: { answerCommentId: null } });
            expect(await removeCommentAttachment(member, itemId, comment.id, target.id)).toEqual({ removed: true });
            const after = (await listComments(member, itemId)).items.find((c) => c.id === comment.id)!;
            expect(after.attachments.map((x) => x.id)).toEqual([comment.attachments[1]!.id]);
        });
    });

    describe("the list's paperclip (owner decision 517)", () => {
        it("counts an item's own live, listed files in the list, a board column, My Work and the live rows, never a comment's or a removed one", async () => {
            // By now the item holds live files of its own, removed ones and its comments' files.
            const own = await prisma.attachment.count({ where: { tenantId, workItemId: itemId, commentId: null, placement: 'LISTED', deletedAt: null } });
            const comments = await prisma.attachment.count({ where: { tenantId, workItemId: itemId, commentId: { not: null }, deletedAt: null } });
            const removed = await prisma.attachment.count({ where: { tenantId, workItemId: itemId, commentId: null, deletedAt: { not: null } } });
            expect(own).toBeGreaterThan(0);
            expect(comments).toBeGreaterThan(0);
            expect(removed).toBeGreaterThan(0);
            const bare = await seedWorkItem(prisma, tenantId, world, { title: 'Nothing attached', createdByUserId: member.userId, sortKey: 'W' });

            const countsOf = (rows: ReadonlyArray<{ id: string; attachmentCount: number }>) => Object.fromEntries(rows.filter((r) => r.id === itemId || r.id === bare.id).map((r) => [r.id, r.attachmentCount]));
            const expected = { [itemId]: own, [bare.id]: 0 };
            expect(countsOf((await listWorkItems(viewer, { projectId: world.projectId })).items)).toEqual(expected);
            expect(countsOf((await listWorkItems(viewer, { projectId: world.projectId, stateId: world.defaultStateId })).items)).toEqual(expected);
            expect(countsOf((await listWorkItems(member, { createdById: member.userId })).items)).toEqual(expected);
            expect(countsOf((await listWorkItems(viewer, { ids: [itemId, bare.id].join(',') })).items)).toEqual(expected);
            const live = await getWorkItemRows(viewer, [itemId, bare.id]);
            expect(countsOf(live.rows.flatMap((r) => (r.access === 'read' ? [r] : [])))).toEqual(expected);
        });
    });

    it('keeps the audit chain whole', async () => {
        expect((await verifyAuditChain(tenantId)).valid).toBe(true);
    });
});
