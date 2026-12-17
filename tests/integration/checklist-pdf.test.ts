/**
 * A completed checklist record's PDF and its sending, against a real Postgres
 * (sub-phase 4.5c; docs/porting/maps/4.5.md, "The PDF", "The outbox's
 * attachment reference" and "Notifications and sending the PDF"; owner
 * decisions 474 and 475; ADR 0018):
 *
 *   - the PDF job renders once per record, as the workspace's system user,
 *     into a `GENERATED` attachment of the record that 4.4's file check takes
 *     like any upload; a second run files nothing;
 *   - the PDF holds the record's text, the hash on every page, and reads as a
 *     reader's viewer would read it;
 *   - the check's continuation queues the send, or renders once more a PDF
 *     the check could not finish, and nobody else hears of a PDF's check;
 *   - the send rings and mails each person once (the record's list, the
 *     starter, the person who completed it, the signers; members with
 *     `checklists.view` only), never the BCC mailbox, and only once a record;
 *   - `processOutbox` attaches the PDF only while it is CLEAN, and says when
 *     it is not attached;
 *   - the outbox's attachment, its type and the preference's daily delivery
 *     are refused by the database for any writer;
 *   - the sweep queues a record left without a PDF, within its day, and no
 *     render without a store; once the day has passed without a PDF, or at
 *     once without a store, the record is sent without it, once, and a PDF
 *     filed later sends nothing more (owner decision 554);
 *   - the largest record a checklist allows renders inside a memory ceiling,
 *     its footer on every page.
 *
 * Written fresh for Islestone.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';

import type { FileCheck, PrismaClient } from '@prisma/client';
import sharp from 'sharp';

jest.mock('@/app-layer/jobs/queue', () => ({ enqueue: jest.fn(async () => ({ id: 'job' })) }));

import { buildTenantSystemJobContext } from '@/app-layer/context-system';
import { enqueue } from '@/app-layer/jobs/queue';
import { processChecklistRecordPdf, processChecklistRecordPdfSweep } from '@/app-layer/jobs/checklist-records';
import { CHECKLIST_PDF_NOTE, CHECKLIST_PDF_NOTE_MARKER } from '@/app-layer/notifications/email/checklist-record-completed';
import { processOutbox } from '@/app-layer/notifications/processOutbox';
import { ChecklistRecordRepository, evidenceStateOf } from '@/app-layer/repositories/ChecklistRecordRepository';
import type { RequestContext } from '@/app-layer/types';
import { afterFileCheck } from '@/app-layer/usecases/attachment-effects';
import { readAttachmentFile } from '@/app-layer/usecases/attachment';
import { createChecklist } from '@/app-layer/usecases/checklist';
import { completeChecklistRecord, getChecklistRecord, recordCheckResult, signChecklistRecordSection, startChecklistRecord } from '@/app-layer/usecases/checklist-record';
import { renderChecklistRecordPdf, renderChecklistRecordPdfToFile } from '@/app-layer/usecases/checklist-record-pdf';
import { afterChecklistRecordPdfCheck, sendChecklistRecordCompleted } from '@/app-layer/usecases/checklist-record-send';
import { checkUpload } from '@/app-layer/usecases/file-check';
import { createProject } from '@/app-layer/usecases/project';
import { createRecipientList } from '@/app-layer/usecases/recipient-list';
import { createTeam } from '@/app-layer/usecases/team';
import { removeTenantMember } from '@/app-layer/usecases/tenant-admin';
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { verifyAuditChain } from '@/lib/audit';
import type { ChecklistRecordData } from '@/lib/checklists/record-types';
import { runInTenantContext } from '@/lib/db-context';
import { stagedUploadPath } from '@/lib/files/config';
import { FakeScanner } from '@/lib/files/fake-scanner';
import type { FileScanner } from '@/lib/files/clamd';
import { setEmailProvider, ConsoleEmailProvider, type EmailMessage, type EmailProvider } from '@/lib/mailer';
import { PDF_IMAGES_MAX, type ChecklistRecordPdfModel, type PdfImage } from '@/lib/pdf/checklist-record-document';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { availableAttachment, heldAttachment, TINY_PNG } from '../helpers/file-fixture';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `cpdf${Date.now().toString(36)}`;
const HELPER = path.resolve(__dirname, '../helpers/pdf-text.mjs');

const fileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpdf-files-'));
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
    info: Record<string, unknown>;
}

function extract(file: string): Extracted {
    return JSON.parse(execFileSync(process.execPath, [HELPER, file], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })) as Extracted;
}

/** A scanner that answers "the scanner's limits": the file could not be checked (decision 463). */
class UncheckableScanner implements FileScanner {
    async ping(): Promise<boolean> {
        return true;
    }
    async scan(source: AsyncIterable<Buffer>) {
        for await (const chunk of source) void chunk;
        return { kind: 'UNCHECKABLE' as const, reason: 'LIMITS' as const, signature: 'Heuristics.Limits.Exceeded', engine: 'test-scanner' };
    }
}

class CapturingProvider implements EmailProvider {
    public sent: Array<EmailMessage & { attachmentBytes: Buffer[] }> = [];
    async send(msg: EmailMessage): Promise<void> {
        const attachmentBytes: Buffer[] = [];
        for (const a of msg.attachments ?? []) {
            if (Buffer.isBuffer(a.content)) attachmentBytes.push(a.content);
            else {
                const chunks: Buffer[] = [];
                for await (const c of a.content as Readable) chunks.push(Buffer.from(c as Buffer));
                attachmentBytes.push(Buffer.concat(chunks));
            }
        }
        this.sent.push({ ...msg, attachmentBytes });
    }
}

const enqueued = enqueue as unknown as jest.Mock;

describeFn('a checklist record PDF and its sending', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let otherTenantId = '';
    let owner: RequestContext;
    let member: RequestContext;
    let signer: RequestContext;
    let viewer: RequestContext;
    let outsider: RequestContext;
    let removed = '';
    let projectId = '';
    let typeId = '';
    let checklistId = '';
    let sectionKey = '';
    let provider: CapturingProvider;

    const system = (job: string) => buildTenantSystemJobContext({ tenantId, job, tenantSlug: TAG });
    const checkOf = (w: ChecklistRecordData, title: string) => w.sections.flatMap((s) => s.checks).find((c) => c.title === title)!;

    /** A record of the checklist, worked through and completed by `member`, signed by `signer`. */
    async function completedRecord(name: string): Promise<ChecklistRecordData> {
        const w = await startChecklistRecord(member, { checklistId, projectId, name, signers: { [sectionKey]: signer.userId } });
        await recordCheckResult(member, w.id, checkOf(w, 'Gate locked').id, { value: 'PASSED', remark: 'Padlock <b>on</b>' });
        await recordCheckResult(member, w.id, checkOf(w, 'Lights on').id, { value: 'FAILED', workItem: { create: { typeId, title: 'Replace the north floodlight' } } });
        const alarm = await recordCheckResult(member, w.id, checkOf(w, 'Alarm set').id, { value: 'PASSED' });
        await availableAttachment(member, { workItemId: null, checkResultId: alarm.result.id, bytes: TINY_PNG, fileName: 'alarm-panel.png' });
        await signChecklistRecordSection(signer, w.id, w.sections[0]!.id);
        const before = await getChecklistRecord(member, w.id);
        return completeChecklistRecord(member, w.id, before.version);
    }

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: `${TAG} Works`, slug: TAG })).id;
        otherTenantId = (await createTenantWithDek({ name: `${TAG}-b`, slug: `${TAG}-b` })).id;
        const mk = async (role: 'OWNER' | 'MEMBER' | 'VIEWER', n: string) => {
            const u = await prisma.user.create({ data: { email: `${n.toLowerCase()}-${TAG}@example.test`, name: n } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            return makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-${n}` });
        };
        owner = await mk('OWNER', 'Olive');
        member = await mk('MEMBER', 'Max');
        signer = await mk('MEMBER', 'Sid');
        viewer = await mk('VIEWER', 'Vic');
        const rae = await mk('MEMBER', 'Rae');
        removed = rae.userId;
        const bea = await prisma.user.create({ data: { email: `bea-${TAG}@example.test`, name: 'Bea' } });
        await prisma.tenantMembership.create({ data: { tenantId: otherTenantId, userId: bea.id, role: 'OWNER' } });
        outsider = makeRequestContext('OWNER', { tenantId: otherTenantId, userId: bea.id, tenantSlug: `${TAG}-b` });
        const team = await createTeam(owner, { name: 'Site' });
        projectId = (await createProject(owner, { teamId: team.id, name: 'Depot', keyPrefix: 'DEP' })).id;
        typeId = (await listWorkItemTypes(owner))[0]!.id;
        const list = await createRecipientList(owner, null, { name: `Site leads ${TAG}`, userIds: [viewer.userId, removed] });
        const checklist = (
            await createChecklist(member, projectId, {
                name: 'Night closing',
                recipientListId: list.id,
                sections: [
                    {
                        title: 'Outside',
                        signOffRequired: true,
                        checks: [{ title: 'Gate locked' }, { title: 'Lights on', failNeedsWorkItem: true }, { title: 'Alarm set', evidenceRequired: true }],
                    },
                ],
            })
        ).checklist;
        checklistId = checklist.id;
        sectionKey = checklist.current.sections[0]!.sectionKey;
        // A removed member stays named on the list's history and is never rung.
        await removeTenantMember(owner, { membershipId: (await prisma.tenantMembership.findFirstOrThrow({ where: { tenantId, userId: removed } })).id });
        // The workspace keeps a BCC mailbox; this email type never copies it.
        await prisma.tenantNotificationSettings.upsert({
            where: { tenantId },
            update: { bccMailbox: `audit-${TAG}@example.test` },
            create: { tenantId, enabled: true, defaultFromEmail: 'islestone@example.test', bccMailbox: `audit-${TAG}@example.test` },
        });
        provider = new CapturingProvider();
        setEmailProvider(provider);
    }, 60_000);

    afterAll(async () => {
        setEmailProvider(new ConsoleEmailProvider());
        await resetDatabase(prisma);
    });

    describe('rendering, the check and the send', () => {
        let w: ChecklistRecordData;
        let pdfAttachmentId = '';
        let uploadId = '';

        beforeAll(async () => {
            w = await completedRecord('Friday close');
        }, 60_000);

        it('says the PDF is being prepared until it is filed', async () => {
            const view = await getChecklistRecord(viewer, w.id);
            expect(view).toMatchObject({ status: 'COMPLETED', pdf: null, pdfPreparing: true });
            const started = await startChecklistRecord(member, { checklistId, projectId, signers: { [sectionKey]: signer.userId } });
            expect(started).toMatchObject({ pdf: null, pdfPreparing: false });
        });

        it('renders once, as the system user, into a GENERATED attachment of the record; a second run files nothing', async () => {
            const sys = await system('checklist-record-pdf');
            const filed = await renderChecklistRecordPdf(sys, w.id);
            expect(filed).toMatchObject({ outcome: 'FILED' });
            if (filed.outcome !== 'FILED') throw new Error('not filed');
            pdfAttachmentId = filed.attachmentId;
            uploadId = filed.uploadId;
            expect(await renderChecklistRecordPdf(sys, w.id)).toEqual({ outcome: 'FILED_ALREADY' });
            const row = await prisma.attachment.findFirstOrThrow({ where: { id: pdfAttachmentId }, include: { storedFile: true } });
            expect(row).toMatchObject({ parent: 'CHECKLIST_RECORD', placement: 'GENERATED', checklistRecordId: w.id, workItemId: null, checkResultId: null, createdByUserId: sys.userId });
            // No synthetic CLEAN: the file waits for 4.4's check like any upload.
            expect(row.storedFile.check).toBe('PENDING');
            expect(row.storedFile.fileName).toMatch(/^v\d+:/);
            expect(Number(row.storedFile.byteCount)).toBe(filed.bytes);
            expect(await prisma.fileUpload.count({ where: { id: uploadId, checklistRecordId: w.id, placement: 'GENERATED' } })).toBe(1);
            expect(await prisma.auditLog.count({ where: { tenantId, action: 'CHECKLIST_RECORD_PDF_FILED', entityId: w.id } })).toBe(1);
            // The database holds one live PDF a record, for any writer.
            await expect(
                prisma.attachment.create({ data: { tenantId, storedFileId: row.storedFileId, parent: 'CHECKLIST_RECORD', placement: 'GENERATED', checklistRecordId: w.id, createdByUserId: sys.userId } }),
            ).rejects.toThrow(/Attachment_one_live_generated_per_record|Unique constraint/);
            // And a record's file is always GENERATED; nothing else is.
            await expect(
                prisma.attachment.create({ data: { tenantId, storedFileId: row.storedFileId, parent: 'CHECKLIST_RECORD', placement: 'LISTED', checklistRecordId: w.id, createdByUserId: sys.userId } }),
            ).rejects.toThrow(/Attachment_placement_parent/);
        });

        it("holds the record's text as text, its footer on every page, tagged in English", () => {
            const extracted = extract(stagedUploadPath(uploadId));
            const text = extracted.pages.join('\n');
            expect(text).toContain('Night closing');
            expect(text).toContain('Friday close');
            expect(text).toContain('Padlock on');
            expect(text).toContain('Replace the north floodlight');
            expect(text).toContain('alarm-panel.png');
            expect(text).toContain(`${TAG} Works`);
            extracted.pages.forEach((page, i) => {
                expect(page).toContain(`Page ${i + 1} of ${extracted.pages.length}`);
                expect(page).toContain(w.contentHash!);
            });
            expect(extracted.marked).toBe(true);
            expect(extracted.roles).toEqual(expect.arrayContaining(['Document', 'H1', 'H2', 'H3', 'Table']));
        });

        it("the check's continuation queues the send, and nobody else hears of the PDF's check", async () => {
            const sys = await system('file-check');
            const heard: Array<[string, string]> = [];
            const outcome = await checkUpload(sys, uploadId, {
                scanner: new FakeScanner(),
                afterCheck: (storedFileId, o) =>
                    o === 'CLEAN' || o === 'QUARANTINED' || o === 'UNCHECKED'
                        ? afterFileCheck(sys, storedFileId, o, { afterRecordPdf: async (recordId, oo) => void heard.push([recordId, oo]) })
                        : Promise.resolve(),
            });
            expect(outcome).toBe('CLEAN');
            expect(heard).toEqual([[w.id, 'CLEAN']]);
            expect(await prisma.notification.count({ where: { tenantId, type: { in: ['FILE_QUARANTINED', 'FILE_UNCHECKED'] } } })).toBe(0);
            const sends: string[] = [];
            const next = await afterChecklistRecordPdfCheck(sys, w.id, 'CLEAN', {
                enqueueRerender: async () => {
                    throw new Error('no re-render of a checked PDF');
                },
                enqueueSend: async (id) => void sends.push(id),
            });
            expect(next).toBe('SEND');
            expect(sends).toEqual([w.id]);
        });

        it('the record shows its PDF, made by nobody, never removable; a reader of checklists downloads it, another workspace never', async () => {
            const view = await getChecklistRecord(viewer, w.id);
            expect(view.pdfPreparing).toBe(false);
            expect(view.pdf).toMatchObject({ id: pdfAttachmentId, state: 'available', createdBy: null, removable: false });
            const read = await readAttachmentFile(viewer, pdfAttachmentId, 'download');
            expect(read).toBeTruthy();
            await expect(readAttachmentFile(outsider, pdfAttachmentId, 'download')).rejects.toMatchObject({ status: 404 });
        });

        it("sends once: each person once, members with checklists.view only, the PDF named on each email, never the BCC mailbox", async () => {
            const sys = await system('checklist-record-send');
            const sent = await sendChecklistRecordCompleted(sys, w.id);
            expect(sent).toMatchObject({ outcome: 'SENT', attached: true });
            const bells = await prisma.notification.findMany({ where: { tenantId, type: 'CHECKLIST_RECORD_COMPLETED', linkUrl: { contains: w.id } }, select: { userId: true, title: true, body: true } });
            // The list (the viewer; the removed member never), the starter who also completed it, the signer.
            expect(bells.map((b) => b.userId).sort()).toEqual([member.userId, signer.userId, viewer.userId].sort());
            expect(bells[0]!.title).toBe('Checklist record completed');
            for (const b of bells) {
                expect(b.body).not.toContain('Padlock');
                expect(b.body).not.toContain('Gate locked');
            }
            const rows = await prisma.notificationOutbox.findMany({ where: { tenantId, type: 'CHECKLIST_RECORD_COMPLETED' } });
            expect(rows).toHaveLength(3);
            for (const r of rows) expect(r.attachmentId).toBe(pdfAttachmentId);
            expect(await sendChecklistRecordCompleted(sys, w.id)).toEqual({ outcome: 'SENT_ALREADY' });
            expect(await prisma.notificationOutbox.count({ where: { tenantId, type: 'CHECKLIST_RECORD_COMPLETED' } })).toBe(3);
            expect(await prisma.auditLog.count({ where: { tenantId, action: 'CHECKLIST_RECORD_SENT', entityId: w.id } })).toBe(1);

            // Another type's email in the same drain, to show the workspace's BCC mailbox is real.
            await prisma.notificationOutbox.create({
                data: { tenantId, type: 'WORK_ITEM_ASSIGNED', toEmail: `max-${TAG}@example.test`, subject: 'Assigned', bodyText: 'b', dedupeKey: `${TAG}-assigned`, status: 'PENDING' },
            });
            await processOutbox({});
            const mails = provider.sent.filter((m) => m.template === 'CHECKLIST_RECORD_COMPLETED');
            expect(mails).toHaveLength(3);
            for (const m of mails) {
                expect(m.bcc).toBeUndefined();
                expect(m.attachments).toHaveLength(1);
                expect(m.attachments![0]!.filename).toBe('Night closing – Friday close.pdf');
                expect(m.attachmentBytes[0]!.subarray(0, 5).toString('latin1')).toBe('%PDF-');
                expect(m.text).toContain(CHECKLIST_PDF_NOTE.attached);
                expect(m.text).not.toContain(CHECKLIST_PDF_NOTE_MARKER);
                expect(m.text).not.toContain('Padlock');
                expect(m.text).not.toContain('alarm-panel');
            }
            expect(provider.sent.find((m) => m.template === 'WORK_ITEM_ASSIGNED')?.bcc).toBe(`audit-${TAG}@example.test`);
        });

        it('a row whose PDF is gone sends a link and says so', async () => {
            provider.sent = [];
            await prisma.notificationOutbox.create({
                data: {
                    tenantId,
                    type: 'CHECKLIST_RECORD_COMPLETED',
                    toEmail: `max-${TAG}@example.test`,
                    subject: 'A checklist record was completed',
                    bodyText: `Hello,\n\n${CHECKLIST_PDF_NOTE_MARKER}\n`,
                    dedupeKey: `${TAG}-no-pdf`,
                    status: 'PENDING',
                },
            });
            await processOutbox({});
            const mail = provider.sent.find((m) => m.template === 'CHECKLIST_RECORD_COMPLETED')!;
            expect(mail.attachments ?? []).toEqual([]);
            expect(mail.text).toContain(CHECKLIST_PDF_NOTE.unavailable);
        });

        it("the database names a record's PDF only on this email, and never takes it daily", async () => {
            const evidence = await prisma.attachment.findFirstOrThrow({ where: { tenantId, parent: 'CHECK_RESULT' } });
            const base = { tenantId, toEmail: `x-${TAG}@example.test`, subject: 's', bodyText: 'b', status: 'PENDING' as const };
            await expect(prisma.notificationOutbox.create({ data: { ...base, type: 'WORK_ITEM_ASSIGNED', dedupeKey: `${TAG}-a`, attachmentId: pdfAttachmentId } })).rejects.toThrow(
                /NotificationOutbox_attachment_type/,
            );
            await expect(prisma.notificationOutbox.create({ data: { ...base, type: 'CHECKLIST_RECORD_COMPLETED', dedupeKey: `${TAG}-b`, attachmentId: evidence.id } })).rejects.toThrow(
                /OUTBOX_ATTACHMENT_NOT_RECORD_PDF/,
            );
            await expect(
                prisma.notificationPreference.create({ data: { tenantId, userId: member.userId, type: 'CHECKLIST_RECORD_COMPLETED', inApp: true, emailDelivery: 'DAILY' } }),
            ).rejects.toThrow(/NotificationPreference_no_daily_types/);
            await expect(
                prisma.notificationPreference.create({ data: { tenantId, userId: member.userId, type: 'CHECKLIST_RECORD_COMPLETED', inApp: true, emailDelivery: 'IMMEDIATE' } }),
            ).resolves.toBeTruthy();
        });
    });

    describe('a PDF the check could not finish', () => {
        it('is rendered once more, replacing the first; a second that cannot be checked either is sent with a link', async () => {
            const w = await completedRecord('Saturday close');
            const sys = await system('checklist-record-pdf');
            const first = await renderChecklistRecordPdf(sys, w.id);
            if (first.outcome !== 'FILED') throw new Error('not filed');
            expect(await checkUpload(sys, first.uploadId, { scanner: new UncheckableScanner() })).toBe('UNCHECKED');
            const queued: string[] = [];
            const deps = { enqueueRerender: async (id: string) => void queued.push(`rerender:${id}`), enqueueSend: async (id: string) => void queued.push(`send:${id}`) };
            expect(await afterChecklistRecordPdfCheck(sys, w.id, 'UNCHECKED', deps)).toBe('RERENDER');
            // Only a re-render replaces a PDF, and only one its check could not finish.
            expect(await renderChecklistRecordPdf(sys, w.id)).toEqual({ outcome: 'FILED_ALREADY' });
            const second = await renderChecklistRecordPdf(sys, w.id, { rerender: true });
            if (second.outcome !== 'FILED') throw new Error('not filed again');
            expect(await prisma.attachment.findFirstOrThrow({ where: { id: first.attachmentId } })).toMatchObject({ deletedAt: expect.any(Date) });
            expect((await getChecklistRecord(viewer, w.id)).pdf).toMatchObject({ id: second.attachmentId, state: 'checking' });
            expect(await renderChecklistRecordPdf(sys, w.id, { rerender: true })).toEqual({ outcome: 'NOT_DUE' });
            expect(await checkUpload(sys, second.uploadId, { scanner: new UncheckableScanner() })).toBe('UNCHECKED');
            expect(await afterChecklistRecordPdfCheck(sys, w.id, 'UNCHECKED', deps)).toBe('SEND');
            expect(queued).toEqual([`rerender:${w.id}`, `send:${w.id}`]);
            // The sweep renders neither again.
            enqueued.mockClear();
            await processChecklistRecordPdfSweep({ tenantId, now: new Date(Date.now() + 11 * 60_000) });
            expect(enqueued.mock.calls.filter((c) => c[1]?.recordId === w.id)).toEqual([]);
            // The send names the PDF; processOutbox sends a link (an UNCHECKED file is never attached).
            provider.sent = [];
            expect(await sendChecklistRecordCompleted(await system('checklist-record-send'), w.id)).toMatchObject({ outcome: 'SENT', attached: true });
            await processOutbox({});
            const mails = provider.sent.filter((m) => m.template === 'CHECKLIST_RECORD_COMPLETED');
            expect(mails.length).toBeGreaterThan(0);
            for (const m of mails) {
                expect(m.attachments ?? []).toEqual([]);
                expect(m.text).toContain(CHECKLIST_PDF_NOTE.unavailable);
            }
        }, 60_000);
    });

    describe('the sweep', () => {
        it('queues a completed record with no PDF after ten minutes, within its day, and no render without a store', async () => {
            const w = await completedRecord('Sunday close');
            const completedAt = new Date((await getChecklistRecord(member, w.id)).completedAt!);
            const sweep = async (offsetMs: number) => {
                enqueued.mockClear();
                await processChecklistRecordPdfSweep({ tenantId, now: new Date(completedAt.getTime() + offsetMs) });
                return enqueued.mock.calls.filter((c) => c[0] === 'checklist-record-pdf' && c[1]?.recordId === w.id).map((c) => c[1]);
            };
            expect(await sweep(5 * 60_000)).toEqual([]);
            expect(await sweep(11 * 60_000)).toEqual([{ tenantId, recordId: w.id, fromSweep: true }]);
            expect(await sweep(26 * 60 * 60_000)).toEqual([]);
            const store = process.env.STORAGE_PROVIDER;
            delete process.env.STORAGE_PROVIDER;
            try {
                expect(await sweep(11 * 60_000)).toEqual([]);
            } finally {
                process.env.STORAGE_PROVIDER = store;
            }
        });

        // Owner decision 554: a record the window passed without a PDF, or any
        // completed record when the deployment has no store, is sent without
        // it, once; a PDF that appears later sends nothing more.
        const sendsQueued = async (recordId: string, at: Date) => {
            enqueued.mockClear();
            const r = await processChecklistRecordPdfSweep({ tenantId, now: at });
            return { sends: enqueued.mock.calls.filter((c) => c[0] === 'checklist-record-send' && c[1]?.recordId === recordId).map((c) => c[1]), result: r };
        };

        it('sends a record without its PDF once the window has passed, once, and a PDF filed later sends nothing more', async () => {
            const w = await completedRecord('Monday close');
            const completedAt = new Date((await getChecklistRecord(member, w.id)).completedAt!);
            const at = (ms: number) => new Date(completedAt.getTime() + ms);
            // While the window is open the sweep renders and sends nothing.
            expect((await sendsQueued(w.id, at(11 * 60_000))).sends).toEqual([]);
            expect((await sendsQueued(w.id, at(24 * 60 * 60_000))).sends).toEqual([]);
            // Past it, the send is queued, with nothing but the record.
            const past = await sendsQueued(w.id, at(25 * 60 * 60_000 + 60_000));
            expect(past.sends).toEqual([{ tenantId, recordId: w.id }]);
            expect(past.result.sends).toBeGreaterThanOrEqual(1);
            // The send goes without an attachment, and says the PDF is not available.
            provider.sent = [];
            const sys = await system('checklist-record-send');
            expect(await sendChecklistRecordCompleted(sys, w.id)).toMatchObject({ outcome: 'SENT', attached: false });
            const rows = await prisma.notificationOutbox.findMany({ where: { tenantId, type: 'CHECKLIST_RECORD_COMPLETED', dedupeKey: { contains: w.id } } });
            expect(rows.length).toBeGreaterThan(0);
            for (const r of rows) expect(r.attachmentId).toBeNull();
            await processOutbox({});
            const mails = provider.sent.filter((m) => m.template === 'CHECKLIST_RECORD_COMPLETED');
            expect(mails).toHaveLength(rows.length);
            for (const m of mails) {
                expect(m.attachments ?? []).toEqual([]);
                expect(m.text).toContain(CHECKLIST_PDF_NOTE.unavailable);
            }
            expect(await prisma.notification.count({ where: { tenantId, type: 'CHECKLIST_RECORD_COMPLETED', linkUrl: { contains: w.id } } })).toBe(3);
            // A sent record is never queued again, however long the sweep goes on.
            expect((await sendsQueued(w.id, at(26 * 60 * 60_000))).sends).toEqual([]);
            // A PDF filed after the send: its check's continuation asks for the send, which sends nothing.
            const pdf = await renderChecklistRecordPdf(await system('checklist-record-pdf'), w.id);
            if (pdf.outcome !== 'FILED') throw new Error('not filed');
            expect(await checkUpload(sys, pdf.uploadId, { scanner: new FakeScanner() })).toBe('CLEAN');
            const later: string[] = [];
            expect(await afterChecklistRecordPdfCheck(sys, w.id, 'CLEAN', { enqueueRerender: async () => undefined, enqueueSend: async (id) => void later.push(id) })).toBe('SEND');
            expect(later).toEqual([w.id]);
            expect(await sendChecklistRecordCompleted(sys, w.id)).toEqual({ outcome: 'SENT_ALREADY' });
            expect(await prisma.notificationOutbox.count({ where: { tenantId, type: 'CHECKLIST_RECORD_COMPLETED', dedupeKey: { contains: w.id } } })).toBe(rows.length);
            expect(await prisma.notification.count({ where: { tenantId, type: 'CHECKLIST_RECORD_COMPLETED', linkUrl: { contains: w.id } } })).toBe(3);
            expect(await prisma.auditLog.count({ where: { tenantId, action: 'CHECKLIST_RECORD_SENT', entityId: w.id } })).toBe(1);
        }, 60_000);

        it('with no store, sends a completed record without its PDF ten minutes after completion, and renders nothing', async () => {
            const w = await completedRecord('Tuesday close');
            const completedAt = new Date((await getChecklistRecord(member, w.id)).completedAt!);
            const store = process.env.STORAGE_PROVIDER;
            delete process.env.STORAGE_PROVIDER;
            try {
                // The PDF job finds no store and queues the send at once.
                enqueued.mockClear();
                expect(await processChecklistRecordPdf({ tenantId, recordId: w.id })).toBe('NO_STORE');
                expect(enqueued.mock.calls).toEqual([['checklist-record-send', { tenantId, recordId: w.id }]]);
                // The sweep is the backstop: nothing before ten minutes, then the send, never a render.
                expect((await sendsQueued(w.id, new Date(completedAt.getTime() + 5 * 60_000))).sends).toEqual([]);
                const queued = await sendsQueued(w.id, new Date(completedAt.getTime() + 11 * 60_000));
                expect(queued.sends).toEqual([{ tenantId, recordId: w.id }]);
                expect(enqueued.mock.calls.filter((c) => c[0] === 'checklist-record-pdf')).toEqual([]);
                expect(queued.result).toMatchObject({ queued: 0, rerenders: 0 });
                const sys = await system('checklist-record-send');
                expect(await sendChecklistRecordCompleted(sys, w.id)).toMatchObject({ outcome: 'SENT', attached: false });
                expect((await sendsQueued(w.id, new Date(completedAt.getTime() + 12 * 60_000))).sends).toEqual([]);
                expect(await sendChecklistRecordCompleted(sys, w.id)).toEqual({ outcome: 'SENT_ALREADY' });
                // The page says no PDF was made.
                expect(await getChecklistRecord(viewer, w.id)).toMatchObject({ pdf: null, pdfPreparing: false });
            } finally {
                process.env.STORAGE_PROVIDER = store;
            }
        }, 60_000);

        it('every write was audited and the chain verifies', async () => {
            expect((await verifyAuditChain(tenantId)).valid).toBe(true);
        });
    });

    describe("the reads of a record's evidence by its results' ids (issue #219)", () => {
        let a: ChecklistRecordData;
        let b: ChecklistRecordData;
        let open: ChecklistRecordData;
        let empty: ChecklistRecordData;

        beforeAll(async () => {
            a = await completedRecord('Evidence A');
            b = await completedRecord('Evidence B');
            // A Started record with files on two results: two on one (one held), one on another.
            open = await startChecklistRecord(member, { checklistId, projectId, name: 'Evidence open', signers: { [sectionKey]: signer.userId } });
            const gate = await recordCheckResult(member, open.id, checkOf(open, 'Gate locked').id, { value: 'PASSED' });
            const alarm = await recordCheckResult(member, open.id, checkOf(open, 'Alarm set').id, { value: 'PASSED' });
            await availableAttachment(member, { workItemId: null, checkResultId: gate.result.id, fileName: 'gate.pdf' });
            await availableAttachment(member, { workItemId: null, checkResultId: alarm.result.id, bytes: TINY_PNG, fileName: 'alarm-open.png' });
            await heldAttachment(member, { workItemId: null, checkResultId: alarm.result.id, fileName: 'alarm-held.txt' });
            empty = await startChecklistRecord(member, { checklistId, projectId, signers: { [sectionKey]: signer.userId } });
        }, 120_000);

        it("the PDF's evidence files: as the relation filter read them, and no other record's", async () => {
            const read = (ctx: RequestContext, recordId: string) => runInTenantContext(ctx, (db) => ChecklistRecordRepository.evidenceFilesOf(db, ctx, recordId));
            // The read before issue #219: one statement with a relation filter on the result's record.
            const reference = (recordId: string) =>
                runInTenantContext(member, (db) =>
                    db.attachment.findMany({
                        where: { tenantId, parent: 'CHECK_RESULT', deletedAt: null, checkResult: { tenantId, recordId } },
                        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                        select: {
                            id: true,
                            checkResultId: true,
                            storedFile: {
                                select: { id: true, fileName: true, byteCount: true, sha256: true, check: true, allowedAt: true, storageKey: true, contentType: true, previewKey: true, provider: true },
                            },
                        },
                    }),
                );
            const ofA = await read(member, a.id);
            expect(ofA).toEqual(await reference(a.id));
            expect(ofA.map((f) => f.storedFile.fileName)).toEqual(['alarm-panel.png']);
            const resultsOfA = await prisma.checkResult.findMany({ where: { tenantId, recordId: a.id }, select: { id: true } });
            expect(resultsOfA.map((r) => r.id)).toContain(ofA[0]!.checkResultId);
            const ofB = await read(member, b.id);
            expect(ofB).toEqual(await reference(b.id));
            expect(ofB).toHaveLength(1);
            expect(ofB[0]!.id).not.toBe(ofA[0]!.id);
            const ofOpen = await read(member, open.id);
            expect(ofOpen).toEqual(await reference(open.id));
            expect(ofOpen.map((f) => f.storedFile.fileName).sort()).toEqual(['alarm-held.txt', 'alarm-open.png', 'gate.pdf']);
            // A record with no results reads nothing, and another workspace reads nothing of this one.
            expect(await read(member, empty.id)).toEqual([]);
            expect(await read(outsider, a.id)).toEqual([]);
        });

        it("the view's evidence summary: the counts and hashes the IN (SELECT …) read gave, and no other record's", async () => {
            const read = (ctx: RequestContext, recordId: string) => runInTenantContext(ctx, (db) => ChecklistRecordRepository.evidenceOf(db, ctx, recordId));
            // The read before issue #219, summarised as evidenceOf summarises it. Its rows came in no stated
            // order, so each result's hashes are compared sorted (the record's hash sorts them too).
            const reference = async (ctx: RequestContext, recordId: string) => {
                const rows = await runInTenantContext(ctx, (db) =>
                    db.$queryRaw<Array<{ checkResultId: string; check: FileCheck; allowedAt: Date | null; storageKey: string | null; sha256: string | null }>>`
                        SELECT a."checkResultId", f."check", f."allowedAt", f."storageKey", f."sha256"
                          FROM "Attachment" a
                          JOIN "StoredFile" f ON f."id" = a."storedFileId" AND f."tenantId" = a."tenantId"
                         WHERE a."tenantId" = ${ctx.tenantId} AND a."deletedAt" IS NULL AND a."parent" = 'CHECK_RESULT'
                           AND a."checkResultId" IN (SELECT r."id" FROM "CheckResult" r WHERE r."tenantId" = ${ctx.tenantId} AND r."recordId" = ${recordId})`,
                );
                const counts = new Map<string, { available: number; checking: number; held: number }>();
                const hashes = new Map<string, string[]>();
                for (const row of rows) {
                    const c = counts.get(row.checkResultId) ?? { available: 0, checking: 0, held: 0 };
                    const state = evidenceStateOf(row);
                    c[state]++;
                    counts.set(row.checkResultId, c);
                    if (state === 'available' && row.sha256) hashes.set(row.checkResultId, [...(hashes.get(row.checkResultId) ?? []), row.sha256]);
                }
                return { rows: rows.length, counts, hashes };
            };
            const sorted = (hashes: Map<string, string[]>) => new Map([...hashes].map(([k, v]) => [k, [...v].sort()]));
            for (const w of [a, b, open, empty]) {
                const got = await read(member, w.id);
                const want = await reference(member, w.id);
                expect(got.counts).toEqual(want.counts);
                expect(sorted(got.hashes)).toEqual(sorted(want.hashes));
            }
            expect((await reference(member, open.id)).rows).toBe(3);
            const ofOpen = await read(member, open.id);
            expect([...ofOpen.counts.values()].sort((x, y) => x.available + x.held - (y.available + y.held))).toEqual([
                { available: 1, checking: 0, held: 0 },
                { available: 1, checking: 0, held: 1 },
            ]);
            expect([...ofOpen.hashes.values()].flat()).toHaveLength(2);
            expect((await read(member, empty.id)).counts.size).toBe(0);
            expect((await read(outsider, a.id)).counts.size).toBe(0);
        });
    });

    describe('the largest record', () => {
        it('300 checks with 20 files each and 60 images render inside the ceiling, the footer on every page', async () => {
            const noise = Buffer.alloc(1200 * 900 * 3);
            for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24;
            const jpeg = await sharp(noise, { raw: { width: 1200, height: 900, channels: 3 } }).jpeg({ quality: 72 }).toBuffer();
            const images = new Map<string, PdfImage>();
            const files = (c: number) =>
                Array.from({ length: 20 }, (_, f) => {
                    const id = `img-${c}-${f}`;
                    const embed = f === 0 && images.size < PDF_IMAGES_MAX;
                    if (embed) images.set(id, { data: Buffer.from(jpeg), width: 1200, height: 900 });
                    return { name: `photo-${c}-${f}.jpg`, bytes: 512_000, sha256: 'a'.repeat(64), state: 'CLEAN' as const, imageId: embed ? id : null, imageOmitted: f === 0 && !embed };
                });
            const model: ChecklistRecordPdfModel = {
                workspaceName: 'Acme',
                checklistName: 'Обход на обекта',
                versionNumber: 7,
                recordName: 'The largest',
                projectName: 'Сграда А',
                workItem: null,
                startedBy: 'Мария Иванова',
                startedAt: '1 Dec 2026, 09:00 (Europe/Sofia)',
                completedBy: 'Мария Иванова',
                completedAt: '2 Dec 2026, 17:30 (Europe/Sofia)',
                counts: { checks: 300, passed: 300, failed: 0, notApplicable: 0, itemsOpened: 0 },
                link: 'https://islestone.test/t/acme/checklists/records/big',
                contentHash: 'f'.repeat(64),
                sections: Array.from({ length: 30 }, (_, s) => ({
                    title: `Раздел ${s + 1}`,
                    signOff: { signedBy: 'Георги Петров', signedAt: '2 Dec 2026, 17:00 (Europe/Sofia)', resultsHash: 'd'.repeat(64) },
                    checks: Array.from({ length: 10 }, (_, k) => ({
                        title: `Проверка ${s * 10 + k + 1}: оградата, табелите и осветлението`,
                        value: 'PASSED' as const,
                        remark: 'Всичко е наред. '.repeat(20),
                        recordedBy: 'Мария Иванова',
                        recordedAt: '1 Dec 2026, 10:00 (Europe/Sofia)',
                        workItem: null,
                        evidence: files(s * 10 + k),
                    })),
                })),
                removed: [],
            };
            const file = path.join(fileRoot, 'largest.pdf');
            const base = process.memoryUsage().rss;
            let peak = base;
            const sampler = setInterval(() => {
                peak = Math.max(peak, process.memoryUsage().rss);
            }, 10);
            try {
                await renderChecklistRecordPdfToFile(model, images, file);
            } finally {
                clearInterval(sampler);
            }
            peak = Math.max(peak, process.memoryUsage().rss);
            // The worker has 768 MB; one render keeps well inside half of it.
            expect(peak - base).toBeLessThan(384 * 1024 * 1024);
            const extracted = extract(file);
            expect(extracted.pages.length).toBeGreaterThan(100);
            extracted.pages.forEach((page, i) => {
                expect(page).toContain(`Page ${i + 1} of ${extracted.pages.length}`);
                expect(page).toContain('f'.repeat(64));
            });
            expect(extracted.pages.join('\n')).toContain('photo-299-19.jpg');
        }, 300_000);
    });
});
