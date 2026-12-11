/**
 * An electrical design canvas's documentation pack PDF, against a real
 * Postgres (sub-phase 4.6g; owner decisions 408 and 417;
 * `docs/electrical.md`, "The documentation pack and its PDF"):
 *
 *   - the database admits a `GENERATED` attachment on a page beside a
 *     checklist record's, one live a page, and still on nothing else;
 *   - the request is a person's who may change the canvas, audited as an
 *     export; a text page, a whiteboard, the setting off and an archived
 *     project refuse it;
 *   - the render, as the requester, files a tagged PDF of the stored drawing
 *     through 4.4's upload path (no synthetic check), the drawing's linked
 *     item read under the requester's visibility; a second render replaces
 *     the first in its transaction;
 *   - the PDF is the page's own file: read under `pages.view`, never listed
 *     with the page's files, never removed by hand, stale once the drawing is
 *     stored again; another workspace never reads it;
 *   - a person who may no longer change the canvas files nothing; the job
 *     runs as the requester re-resolved, queues the file check of what it
 *     filed, and files nothing for a person who has left.
 *
 * Written fresh for Islestone.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PrismaClient } from '@prisma/client';
import sharp from 'sharp';
import * as Y from 'yjs';

jest.mock('@/app-layer/jobs/queue', () => ({ enqueue: jest.fn(async () => ({ id: 'job' })) }));

import { buildTenantSystemJobContext } from '@/app-layer/context-system';
import { processElectricalPackPdf } from '@/app-layer/jobs/electrical-pack';
import { enqueue } from '@/app-layer/jobs/queue';
import type { RequestContext } from '@/app-layer/types';
import { finishUpload, readAttachmentFile } from '@/app-layer/usecases/attachment';
import { getElectricalPackPdf, requestElectricalPackPdf } from '@/app-layer/usecases/electrical-pack-pdf';
import { prepareUnderlays, renderElectricalPackPdf } from '@/app-layer/usecases/electrical-pack-pdf-render';
import { setElectricalDesignSettings } from '@/app-layer/usecases/electrical-design-settings';
import { checkUpload } from '@/app-layer/usecases/file-check';
import { makeFileThumbnail } from '@/app-layer/usecases/file-thumbnail';
import { createPage } from '@/app-layer/usecases/page';
import { listPageAttachments, pageFileReads, removePageAttachment, startPageUpload } from '@/app-layer/usecases/page-attachment';
import { storeCanvasContent } from '@/app-layer/usecases/page-collaboration';
import { printPage } from '@/app-layer/usecases/page-version';
import { createProject, setProjectArchived } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { createWorkItem } from '@/app-layer/usecases/work-item';
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { verifyAuditChain } from '@/lib/audit';
import { CANVAS_META_MAP, CANVAS_META_REVISION, CANVAS_RECORDS_MAP, CANVAS_SCHEMA_REVISION } from '@/lib/canvas/schema';
import { stagedUploadPath } from '@/lib/files/config';
import { eicarTestString, FakeScanner } from '@/lib/files/fake-scanner';
import { getStorageByName } from '@/lib/storage';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { ASSET, ELECTRICAL_RECORDS, IMAGE, INVERTER } from '../fixtures/canvas/records';
import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `epdf${Date.now().toString(36)}`;
const HELPER = path.resolve(__dirname, '../helpers/pdf-text.mjs');

const fileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'epdf-files-'));
process.env.STORAGE_PROVIDER = 'local';
process.env.FILE_STORAGE_PATH = path.join(fileRoot, 'store');
process.env.FILE_UPLOAD_STAGING_PATH = path.join(fileRoot, 'staging');
process.env.NEXT_TEST_MODE = '1';
process.env.FILE_CHECK_FAKE_SCANNER = '1';
afterAll(() => fs.rmSync(fileRoot, { recursive: true, force: true }));

interface Extracted {
    pages: string[];
    marked: boolean;
    roles: string[];
    images: Array<{ page: number; width: number; height: number }>;
}

function extract(file: string): Extracted {
    const read = JSON.parse(execFileSync(process.execPath, [HELPER, file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })) as Extracted;
    return { ...read, pages: read.pages.map((p) => p.replace(/\s+/g, ' ')) };
}

/** A canvas document's encoded state holding these records at the current revision. */
function stateOf(records: ReadonlyArray<{ id: string; [key: string]: unknown }>): Uint8Array {
    const doc = new Y.Doc();
    doc.transact(() => {
        const map = doc.getMap(CANVAS_RECORDS_MAP);
        for (const r of records) map.set(r.id, r);
        doc.getMap(CANVAS_META_MAP).set(CANVAS_META_REVISION, CANVAS_SCHEMA_REVISION);
    });
    const state = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return state;
}

describeFn('an electrical design canvas: the documentation pack PDF (4.6g)', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let owner: RequestContext;
    let member: RequestContext;
    let viewer: RequestContext;
    let outsider: RequestContext;
    let projectId = '';
    let sldId = '';
    let itemKey = '';
    let records: Array<{ id: string; [key: string]: unknown }> = [];

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: `${TAG} Solar`, slug: TAG })).id;
        const otherTenantId = (await createTenantWithDek({ name: `${TAG}-b`, slug: `${TAG}-b` })).id;
        const mk = async (role: 'OWNER' | 'MEMBER' | 'VIEWER', n: string, tid = tenantId, slug = TAG) => {
            const u = await prisma.user.create({ data: { email: `${n.toLowerCase()}-${TAG}@example.test`, name: n } });
            await prisma.tenantMembership.create({ data: { tenantId: tid, userId: u.id, role } });
            return makeRequestContext(role, { tenantId: tid, userId: u.id, tenantSlug: slug, requestId: `${TAG}-${n}` });
        };
        owner = await mk('OWNER', 'Olive');
        member = await mk('MEMBER', 'Max');
        viewer = await mk('VIEWER', 'Vic');
        outsider = await mk('OWNER', 'Bea', otherTenantId, `${TAG}-b`);
        await setElectricalDesignSettings(owner, { enabled: true });
        const team = await createTeam(owner, { name: 'Field' });
        projectId = (await createProject(owner, { teamId: team.id, name: 'Rooftops', keyPrefix: 'ROOF' })).id;
        const typeId = (await listWorkItemTypes(owner))[0]!.id;
        const item = await createWorkItem(member, { projectId, typeId, title: 'Commission the inverter' });
        itemKey = item.key;
        sldId = (await createPage(member, { projectId, title: 'Depot SLD', kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' })).id;
        // The fixture's drawing, its inverter linked to a real item; its work item card names one nobody can read.
        records = ELECTRICAL_RECORDS.map((r) => (r.id === INVERTER.id ? { ...INVERTER, props: { ...INVERTER.props, workItemId: item.id } } : { ...r })) as typeof records;
        await storeCanvasContent({ tenantId, pageId: sldId, state: stateOf(records), auditFor: [member.userId] });
    }, 60_000);

    afterAll(async () => {
        await resetDatabase(prisma);
    });

    it('the request: a person who may change the canvas, audited as an export; other pages and states refuse it', async () => {
        expect(await requestElectricalPackPdf(member, sldId)).toEqual({ requested: true, pageId: sldId });
        const exported = await prisma.auditLog.findFirstOrThrow({ where: { tenantId, action: 'PAGE_EXPORTED', entityId: sldId } });
        expect(exported.userId).toBe(member.userId);
        expect(exported.detailsJson).toMatchObject({ reason: 'pdf' });

        await expect(requestElectricalPackPdf(viewer, sldId)).rejects.toMatchObject({ status: 403 });
        await expect(requestElectricalPackPdf(outsider, sldId)).rejects.toMatchObject({ status: 404 });
        const text = await createPage(member, { projectId, title: 'Notes' });
        const board = await createPage(member, { projectId, title: 'Board', kind: 'CANVAS' });
        await expect(requestElectricalPackPdf(member, text.id)).rejects.toMatchObject({ status: 404, details: { reason: 'NOT_ELECTRICAL_DESIGN' } });
        await expect(requestElectricalPackPdf(member, board.id)).rejects.toMatchObject({ status: 404, details: { reason: 'NOT_ELECTRICAL_DESIGN' } });
        await expect(getElectricalPackPdf(viewer, board.id)).rejects.toMatchObject({ status: 404 });

        await setElectricalDesignSettings(owner, { enabled: false });
        await expect(requestElectricalPackPdf(member, sldId)).rejects.toMatchObject({ status: 409, details: { reason: 'ELECTRICAL_DESIGN_OFF' } });
        await setElectricalDesignSettings(owner, { enabled: true });

        await setProjectArchived(owner, projectId, true);
        await expect(requestElectricalPackPdf(member, sldId)).rejects.toMatchObject({ status: 409, details: { reason: 'PROJECT_ARCHIVED' } });
        expect(await renderElectricalPackPdf(member, sldId)).toEqual({ outcome: 'ARCHIVED' });
        // An archived project's canvas is read-only: nobody is offered the request.
        expect((await getElectricalPackPdf(member, sldId)).viewer.request).toBe(false);
        await setProjectArchived(owner, projectId, false);

        // A reader sees no PDF and is not offered one; a member is.
        expect(await getElectricalPackPdf(viewer, sldId)).toEqual({ pdf: null, stale: false, viewer: { request: false } });
        expect((await getElectricalPackPdf(member, sldId)).viewer.request).toBe(true);
    });

    it('renders as the requester into a GENERATED attachment of the page, checked like any upload; a second render replaces it', async () => {
        expect(await renderElectricalPackPdf(viewer, sldId)).toEqual({ outcome: 'REFUSED' });
        const first = await renderElectricalPackPdf(member, sldId);
        if (first.outcome !== 'FILED') throw new Error(`not filed: ${first.outcome}`);
        const row = await prisma.attachment.findFirstOrThrow({ where: { id: first.attachmentId }, include: { storedFile: true } });
        expect(row).toMatchObject({ parent: 'PAGE', placement: 'GENERATED', pageId: sldId, workItemId: null, commentId: null, createdByUserId: member.userId, deletedAt: null });
        // No synthetic CLEAN: the file waits for 4.4's check.
        expect(row.storedFile.check).toBe('PENDING');
        expect(Number(row.storedFile.byteCount)).toBe(first.bytes);
        expect(await prisma.fileUpload.count({ where: { id: first.uploadId, pageId: sldId, placement: 'GENERATED' } })).toBe(1);
        // Never a name in the search: a GENERATED file is not listed.
        expect(await prisma.attachmentSearchVector.count({ where: { attachmentId: first.attachmentId } })).toBe(0);

        // The PDF as a reader's viewer reads it: tagged, the drawing's records, the linked item's key, the unread one "No access".
        const read = extract(stagedUploadPath(first.uploadId));
        expect(read.marked).toBe(true);
        expect(read.roles).toEqual(expect.arrayContaining(['Document', 'H1', 'Figure', 'Table']));
        const all = read.pages.join(' ');
        expect(all).toContain('Depot SLD');
        expect(all).toContain('INV1');
        expect(all).toContain(itemKey);
        expect(all).toContain('No access');
        expect(all).toContain('It is not a declaration that the design');
        for (const page of read.pages) expect(page).toMatch(/Page \d+ of \d+/);

        const sys = await buildTenantSystemJobContext({ tenantId, job: 'file-check', tenantSlug: TAG });
        expect(await checkUpload(sys, first.uploadId, { scanner: new FakeScanner() })).toBe('CLEAN');

        const second = await renderElectricalPackPdf(member, sldId);
        if (second.outcome !== 'FILED') throw new Error(`not filed: ${second.outcome}`);
        expect((await prisma.attachment.findUniqueOrThrow({ where: { id: first.attachmentId } })).deletedAt).not.toBeNull();
        expect(await prisma.attachment.count({ where: { tenantId, pageId: sldId, placement: 'GENERATED', deletedAt: null } })).toBe(1);
        const filed = await prisma.auditLog.findMany({ where: { tenantId, action: 'ELECTRICAL_PACK_PDF_FILED', entityId: sldId }, orderBy: { createdAt: 'asc' } });
        expect(filed).toHaveLength(2);
        expect(filed.map((e) => (e.metadataJson as { replacedAttachmentId: string | null }).replacedAttachmentId)).toEqual([null, first.attachmentId]);
        expect(filed.every((e) => e.userId === member.userId)).toBe(true);
        expect(JSON.stringify(filed.map((e) => e.metadataJson))).not.toContain('SLD');
        expect(await checkUpload(sys, second.uploadId, { scanner: new FakeScanner() })).toBe('CLEAN');

        // The database holds one live PDF a page for any writer, and a GENERATED file nowhere but a record or a page.
        await expect(
            prisma.attachment.create({ data: { tenantId, storedFileId: row.storedFileId, parent: 'PAGE', placement: 'GENERATED', pageId: sldId, createdByUserId: member.userId } }),
        ).rejects.toThrow(/Attachment_one_live_generated_per_page|Unique constraint/);
        const itemId = (await prisma.workItem.findFirstOrThrow({ where: { tenantId } })).id;
        await expect(
            prisma.attachment.create({ data: { tenantId, storedFileId: row.storedFileId, parent: 'WORK_ITEM', placement: 'GENERATED', workItemId: itemId, createdByUserId: member.userId } }),
        ).rejects.toThrow(/Attachment_placement_parent/);
        expect((await verifyAuditChain(tenantId)).valid).toBe(true);
    }, 60_000);

    it("is the page's own file: read under pages.view, never listed or removed by hand, stale once the drawing is stored again", async () => {
        const live = await getElectricalPackPdf(viewer, sldId);
        expect(live).toMatchObject({ stale: false, viewer: { request: false }, pdf: { state: 'available', removable: false } });
        const pdfId = live.pdf!.id;
        expect(await readAttachmentFile(viewer, pdfId, 'download', new Date(), pageFileReads(sldId))).toMatchObject({ kind: 'redirect' });
        await expect(readAttachmentFile(outsider, pdfId, 'download', new Date(), pageFileReads(sldId))).rejects.toMatchObject({ status: 404 });

        const files = await listPageAttachments(member, sldId);
        expect([...files.attachments, ...files.embedded].map((a) => a.id)).not.toContain(pdfId);
        await expect(removePageAttachment(member, sldId, pdfId)).rejects.toMatchObject({ status: 409, details: { reason: 'ATTACHMENT_GENERATED' } });

        const moved = records.map((r) => (r.id === INVERTER.id ? { ...r, x: (r.x as number) + 40 } : r));
        await storeCanvasContent({ tenantId, pageId: sldId, state: stateOf(moved), auditFor: [], now: new Date(Date.now() + 60_000) });
        expect((await getElectricalPackPdf(member, sldId)).stale).toBe(true);
    });

    it('the job runs as the requester re-resolved, queues the file check of what it filed, and files nothing for a person who has gone', async () => {
        const enqueued = enqueue as unknown as jest.Mock;
        enqueued.mockClear();
        expect(await processElectricalPackPdf({ tenantId, pageId: sldId, requestedByUserId: member.userId })).toBe('FILED');
        const live = await prisma.attachment.findFirstOrThrow({ where: { tenantId, pageId: sldId, placement: 'GENERATED', deletedAt: null }, include: { storedFile: true } });
        expect(live.createdByUserId).toBe(member.userId);
        const upload = await prisma.fileUpload.findFirstOrThrow({ where: { storedFileId: live.storedFileId } });
        expect(enqueued.mock.calls).toEqual([['file-check', { tenantId, uploadId: upload.id }]]);

        enqueued.mockClear();
        const before = await prisma.attachment.count({ where: { tenantId, pageId: sldId, placement: 'GENERATED' } });
        expect(await processElectricalPackPdf({ tenantId, pageId: sldId, requestedByUserId: outsider.userId })).toBe('REQUESTER_GONE');
        expect(await processElectricalPackPdf({ tenantId, pageId: sldId, requestedByUserId: viewer.userId })).toBe('REFUSED');
        expect(await prisma.attachment.count({ where: { tenantId, pageId: sldId, placement: 'GENERATED' } })).toBe(before);
        expect(enqueued).not.toHaveBeenCalled();
    }, 60_000);
    it('draws its underlays from their checked preview copies, names the others, never reads a held key, and goes stale when one changes (decision 593)', async () => {
        const canvasId = (await createPage(member, { projectId, title: 'Roof plan', kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' })).id;
        const sys = await buildTenantSystemJobContext({ tenantId, job: 'file-check', tenantSlug: TAG });
        const png = await sharp({ create: { width: 120, height: 80, channels: 3, background: { r: 20, g: 120, b: 200 } } }).png().toBuffer();
        const upload = async (bytes: Buffer, fileName: string) => {
            const row = await startPageUpload(member, { pageId: canvasId, target: 'EMBEDDED', fileName, byteCount: BigInt(bytes.length) });
            fs.mkdirSync(path.dirname(stagedUploadPath(row.id)), { recursive: true });
            fs.writeFileSync(stagedUploadPath(row.id), bytes);
            const finished = await finishUpload(member, row.id);
            return { uploadId: row.id, attachmentId: finished.attachmentId! };
        };
        const clean = await upload(png, 'roof.png');
        // An image the scanner names: held.
        const held = await upload(Buffer.concat([png, Buffer.from(eicarTestString(), 'latin1')]), 'survey.png');
        const later = await upload(png, 'later.png');
        expect(await checkUpload(sys, clean.uploadId, { scanner: new FakeScanner() })).toBe('CLEAN');
        expect(await checkUpload(sys, held.uploadId, { scanner: new FakeScanner() })).toBe('QUARANTINED');
        const fileOf = (attachmentId: string) => prisma.attachment.findUniqueOrThrow({ where: { id: attachmentId }, include: { storedFile: true } });
        expect(await makeFileThumbnail(sys, (await fileOf(clean.attachmentId)).storedFileId)).toBe('MADE');

        // Three underlays on the drawing, behind its symbols, each naming one of the canvas's images.
        const underlay = (n: number, attachmentId: string) => [
            { ...ASSET, id: `asset:roof${n}`, props: { ...ASSET.props, src: `islestone-file:${attachmentId}` } },
            { ...IMAGE, id: `shape:roof${n}`, index: `a0${n}`, x: 100 * n, y: 100, isLocked: true, props: { ...IMAGE.props, assetId: `asset:roof${n}` } },
        ];
        const drawing = [
            ...ELECTRICAL_RECORDS.filter((r) => r.id !== IMAGE.id && r.id !== ASSET.id),
            ...underlay(1, clean.attachmentId),
            ...underlay(2, held.attachmentId),
            ...underlay(3, later.attachmentId),
        ] as Array<{ id: string; [key: string]: unknown }>;
        await storeCanvasContent({ tenantId, pageId: canvasId, state: stateOf(drawing), auditFor: [member.userId] });

        const store = getStorageByName('local');
        const reads = jest.spyOn(store, 'readStream');
        try {
            const out = await renderElectricalPackPdf(member, canvasId);
            if (out.outcome !== 'FILED') throw new Error(`not filed: ${out.outcome}`);
            // Only the drawn underlay's preview copy is read: a derived object of this workspace, never the original or a held key.
            const keys = reads.mock.calls.map((c) => c[0]);
            const cleanFile = (await fileOf(clean.attachmentId)).storedFile;
            expect(keys).toEqual([cleanFile.previewKey]);
            expect(keys.every((k) => k.startsWith(`tenants/${tenantId}/derived/`) && k.endsWith('.preview'))).toBe(true);

            const read = extract(stagedUploadPath(out.uploadId));
            const drawingPage = read.pages.findIndex((p) => p.includes('Single-line diagram')) + 1;
            expect(read.images).toHaveLength(1);
            expect(read.images[0]).toMatchObject({ page: drawingPage });
            expect(read.images[0]!.width).toBeLessThanOrEqual(120);
            const all = read.pages.join(' ');
            expect(all).toContain('roof.png');
            expect(all).toMatch(/survey\.png\s*Not drawn: held/);
            expect(all).toMatch(/later\.png\s*Not drawn: being checked/);
            expect(all).toContain('2 underlay images on the drawing are not drawn');

            const filed = await prisma.attachment.findUniqueOrThrow({ where: { id: out.attachmentId } });
            expect(filed.packUnderlaysJson).toEqual({ drawn: [clean.attachmentId], waiting: [held.attachmentId, later.attachmentId].sort() });
            const entry = await prisma.auditLog.findFirstOrThrow({ where: { tenantId, action: 'ELECTRICAL_PACK_PDF_FILED', entityId: canvasId } });
            expect(entry.metadataJson).toMatchObject({ underlaysDrawn: 1, underlaysNotDrawn: 2 });

            // A held key handed to the read is refused before anything is read.
            reads.mockClear();
            const heldFile = (await fileOf(held.attachmentId)).storedFile;
            expect(heldFile.storageKey).toMatch(/\/held\//);
            const refused = await prepareUnderlays(
                member,
                { records: [], underlays: [{ shapeId: 'shape:roof2', attachmentId: held.attachmentId, name: 'survey.png', sha256: null, state: 'drawn' }] },
                new Map([
                    [
                        held.attachmentId,
                        { name: 'survey.png', sha256: null, check: 'CLEAN', allowed: false, preview: true, storedFileId: heldFile.id, previewKey: heldFile.storageKey, provider: heldFile.provider },
                    ],
                ]),
            );
            expect(refused.lines[0]!.state).toBe('unreadable');
            expect(refused.images.size).toBe(0);
            expect(reads).not.toHaveBeenCalled();
        } finally {
            reads.mockRestore();
        }

        // Not stale; the file being checked becomes available, then gets its preview copy: now it would be drawn.
        expect((await getElectricalPackPdf(member, canvasId)).stale).toBe(false);
        expect(await checkUpload(sys, later.uploadId, { scanner: new FakeScanner() })).toBe('CLEAN');
        expect((await getElectricalPackPdf(member, canvasId)).stale).toBe(false);
        expect(await makeFileThumbnail(sys, (await fileOf(later.attachmentId)).storedFileId)).toBe('MADE');
        expect((await getElectricalPackPdf(member, canvasId)).stale).toBe(true);

        // The print view's pack names the same, its drawing leaving out the held one.
        const printed = await printPage(member, canvasId, { pack: true });
        expect(printed.electrical?.pack?.underlays.map((l) => [l.name, l.state])).toEqual([
            ['roof.png', 'drawn'],
            ['survey.png', 'held'],
            ['later.png', 'drawn'],
        ]);
    }, 60_000);
});
