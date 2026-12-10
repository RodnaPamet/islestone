/**
 * Attachments on intake requests (sub-phase 4.4d; docs/porting/maps/4.4.md,
 * "Intake (4.4d; decision 455)" and "Rules no decision names (4.4d, as
 * built)"; decisions 453, 455 and 456), against a real Postgres with the
 * local store in a temporary directory and the in-process scanner. The
 * webhook delivery and Resend's API are fakes, as in `intake-email.test.ts`.
 *
 *   - a VERIFIED sender's email keeps at most 10 files, the first in its
 *     order that are not empty and within the per-file limit, each reserved,
 *     staged under its upload's id and bound to the request as "checking",
 *     the check queued; the rest are counted in `attachmentsDropped`; the
 *     audit entry names counts and bytes, never a name; nothing stays in the
 *     staging directory but the kept files;
 *   - an unverified sender's, and any email while the workspace's switch is
 *     off, keeps none and reserves nothing;
 *   - a follow-up's files join its request;
 *   - the check promotes them as any upload's; a quarantined one rings the
 *     workspace's Owners, worded as an intake email's file, linked to the
 *     request;
 *   - accept copies the files onto the item (attributed to the triager,
 *     searched by name, the usage counted once); merge copies them onto the
 *     item or request it is merged into;
 *   - reading: `intake.view` and the request's visibility, a request's route
 *     never serving another parent's file, another workspace's request 404;
 *   - the request's purge takes its files and leaves the item's copies.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { NextRequest } from 'next/server';
import type { PrismaClient } from '@prisma/client';

const enqueueMock = jest.fn(async (..._a: unknown[]) => ({ id: 'job' }));
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: (...a: unknown[]) => enqueueMock(...a),
}));
const safeFetchMock = jest.fn<Promise<Response>, [string, RequestInit?]>();
jest.mock('@/app-layer/automation/webhook-safety', () => ({
    ...jest.requireActual('@/app-layer/automation/webhook-safety'),
    safeFetch: (url: string, init?: RequestInit) => safeFetchMock(url, init),
}));

import { POST as webhookRoute } from '@/app/api/intake/email/resend/route';
import { buildTenantSystemJobContext } from '@/app-layer/context-system';
import type { RequestContext } from '@/app-layer/types';
import { listWorkItemAttachments, readAttachmentFile } from '@/app-layer/usecases/attachment';
import { afterFileCheck } from '@/app-layer/usecases/attachment-effects';
import { checkUpload } from '@/app-layer/usecases/file-check';
import { getFileSettings, setFileSettings } from '@/app-layer/usecases/file-settings';
import { intakeFileReads, INTAKE_EMAIL_FILES_MAX, listIntakeRequestAttachments } from '@/app-layer/usecases/intake-attachments';
import { processInboundEmail } from '@/app-layer/usecases/intake-email';
import { purgeDecidedRequests } from '@/app-layer/usecases/intake-jobs';
import { acceptIntakeRequest, getIntakeRequest, mergeIntakeRequest } from '@/app-layer/usecases/intake-request';
import { setProjectIntake } from '@/app-layer/usecases/intake-settings';
import { createProject } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { createWorkItemType } from '@/app-layer/usecases/work-item-type';
import { verifyAuditChain } from '@/lib/audit';
import { stagedUploadPath } from '@/lib/files/config';
import { eicarTestString, FakeScanner } from '@/lib/files/fake-scanner';
import { svixSignature } from '@/lib/intake/email/svix';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';
import { resetStorageProviders } from '@/lib/storage';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { TINY_PDF, TINY_PNG } from '../helpers/file-fixture';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `imfile${Date.now().toString(36)}`;
const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'; // pragma: allowlist secret — Svix's published test vector
const AUTHSERV = 'mx.inbound.test';
const DOMAIN = 'in.islestone.cloud';
const DOWNLOAD = 'https://inbound.resend.com/raw/';

interface Part {
    name?: string;
    /** The Content-Disposition value as written, when the test spells it. */
    disposition?: string;
    type?: string;
    bytes: Buffer;
}

interface Message {
    from: string;
    subject: string;
    messageId: string;
    verified: boolean;
    parts: Part[];
}

const messages = new Map<string, Message>();

/** A multipart message: a text body, then each part base64-encoded. */
function eml(m: Message): string {
    const domain = m.from.split('@')[1];
    const lines = [
        ...(m.verified ? [`Authentication-Results: ${AUTHSERV}; spf=pass smtp.mailfrom=${domain}; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`] : []),
        `From: Requester <${m.from}>`,
        `Subject: ${m.subject}`,
        `Message-ID: <${m.messageId}>`,
        'Content-Type: multipart/mixed; boundary="b"',
        '',
        '--b',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'See the files.',
    ];
    for (const p of m.parts) {
        lines.push(
            '--b',
            `Content-Type: ${p.type ?? 'application/octet-stream'}`,
            `Content-Disposition: ${p.disposition ?? `attachment; filename="${p.name ?? 'file.bin'}"`}`,
            'Content-Transfer-Encoding: base64',
            '',
            p.bytes.toString('base64'),
        );
    }
    lines.push('--b--', '');
    return lines.join('\r\n');
}

describeFn('attachments on intake requests', () => {
    let prisma: PrismaClient;
    let root = '';
    let tenantId = '';
    let owner: RequestContext;
    let member: RequestContext;
    let viewer: RequestContext;
    let projectId = '';
    let typeId = '';
    let address = '';
    let seq = 0;
    const saved: Record<string, string | undefined> = {};
    const realFetch = global.fetch;
    const fetchSpy = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>();

    beforeAll(async () => {
        for (const key of ['RESEND_API_KEY', 'RESEND_WEBHOOK_SECRET', 'INTAKE_EMAIL_AUTHSERV_ID', 'INTAKE_EMAIL', 'STORAGE_PROVIDER', 'FILE_STORAGE_PATH', 'FILE_UPLOAD_STAGING_PATH', 'NEXT_TEST_MODE', 'FILE_CHECK_FAKE_SCANNER', 'CLAMAV_HOST']) {
            saved[key] = process.env[key];
        }
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'isl-intake-files-'));
        process.env.RESEND_API_KEY = 're_test_key';
        process.env.RESEND_WEBHOOK_SECRET = SECRET;
        process.env.INTAKE_EMAIL_AUTHSERV_ID = AUTHSERV;
        delete process.env.INTAKE_EMAIL;
        process.env.STORAGE_PROVIDER = 'local';
        process.env.FILE_STORAGE_PATH = path.join(root, 'store');
        process.env.FILE_UPLOAD_STAGING_PATH = path.join(root, 'staging');
        process.env.NEXT_TEST_MODE = '1';
        process.env.FILE_CHECK_FAKE_SCANNER = '1';
        delete process.env.CLAMAV_HOST;
        resetStorageProviders();
        global.fetch = fetchSpy as unknown as typeof fetch;
        fetchSpy.mockImplementation(async (input) => {
            const id = decodeURIComponent(String(input).split('/emails/receiving/')[1] ?? '');
            const m = messages.get(id);
            if (!m) return new Response('{}', { status: 404 });
            return new Response(JSON.stringify({ id, from: `Requester <${m.from}>`, subject: m.subject, message_id: `<${m.messageId}>`, text: 'See the files.', download_url: `${DOWNLOAD}${id}?sig=x` }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        });
        safeFetchMock.mockImplementation(async (url) => {
            const m = messages.get(url.slice(DOWNLOAD.length).split('?')[0]!);
            return m ? new Response(eml(m), { status: 200 }) : new Response('', { status: 404 });
        });

        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        const mk = async (who: string, role: 'OWNER' | 'MEMBER' | 'VIEWER') => {
            const u = await prisma.user.create({ data: { email: `${who}-${TAG}@example.test`, name: who } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            return makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-${who}` });
        };
        owner = await mk('olive', 'OWNER');
        member = await mk('mia', 'MEMBER');
        viewer = await mk('vic', 'VIEWER');
        const team = await createTeam(owner, { name: 'Core' });
        projectId = (await createProject(owner, { teamId: team.id, name: 'Support', keyPrefix: 'SUP' })).id;
        typeId = (await createWorkItemType(owner, { name: 'Ticket' })).id;
        address = (await setProjectIntake(owner, projectId, { enabled: true, emailEnabled: true })).emailAddress!;
    });

    afterAll(async () => {
        global.fetch = realFetch;
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        resetStorageProviders();
        await resetDatabase(prisma);
        await fs.rm(root, { recursive: true, force: true });
    });

    beforeEach(() => enqueueMock.mockClear());

    function deliver(emailId: string, to: string, from: string) {
        const svixId = `msg_${TAG}_${++seq}`;
        const ts = String(Math.floor(Date.now() / 1000));
        const body = JSON.stringify({ type: 'email.received', created_at: new Date().toISOString(), data: { email_id: emailId, from, to: [to], subject: 'ignored here' } });
        return webhookRoute(
            new NextRequest('http://localhost/api/intake/email/resend', {
                method: 'POST',
                body,
                headers: { 'content-type': 'application/json', 'svix-id': svixId, 'svix-timestamp': ts, 'svix-signature': `v1,${svixSignature(SECRET, svixId, ts, body)}`, 'x-forwarded-for': '198.51.100.9' },
            }),
        );
    }

    /** The webhook, then the job it enqueued; the inbound row after. */
    async function receive(m: Message, to = address) {
        const emailId = `em_${TAG}_${++seq}`;
        messages.set(emailId, m);
        expect((await deliver(emailId, to, m.from)).status).toBe(200);
        const row = await prisma.intakeInboundEmail.findUnique({ where: { emailId } });
        const outcome = await processInboundEmail({ tenantId, inboundId: row!.id });
        return { outcome, inbound: (await prisma.intakeInboundEmail.findUnique({ where: { id: row!.id } }))! };
    }

    const msg = (over: Partial<Message> & { from: string }): Message => ({ subject: 'Invoice', messageId: `${TAG}-${++seq}@sender.example`, verified: true, parts: [], ...over });
    /** The file checks the job queued, run as the job runs them. */
    const checkQueued = async () => {
        const system = await buildTenantSystemJobContext({ tenantId, job: 'file-check' });
        const outcomes: string[] = [];
        for (const [name, payload] of enqueueMock.mock.calls) {
            if (name !== 'file-check') continue;
            outcomes.push(await checkUpload(system, (payload as { uploadId: string }).uploadId, { scanner: new FakeScanner() }));
        }
        return outcomes;
    };
    const usage = async () => Number((await prisma.tenantFileUsage.findUnique({ where: { tenantId } }))?.reservedByteCount ?? 0);
    const stagingNames = async () => (await fs.readdir(path.join(root, 'staging')).catch(() => [] as string[])).filter((n) => n.startsWith('intake-email-'));
    const pdf = (n: number) => Buffer.concat([TINY_PDF, Buffer.from(`%${'x'.repeat(n)}\n`, 'latin1')]);

    it('keeps the first ten files of a verified sender that are not empty and within the limit, counts the rest, and names none in the audit entry', async () => {
        const settings = await getFileSettings(owner);
        await setFileSettings(owner, { maxFileBytes: 4_000, maxWorkspaceBytes: null, attachmentsOn: true, intakeEmailAttachments: true }, settings.version);
        const parts: Part[] = [
            { name: 'empty.pdf', bytes: Buffer.alloc(0) },
            { name: 'too-big.pdf', bytes: pdf(5_000) },
            // RFC 2231 and a path: kept under the decoded last segment.
            { disposition: "attachment; filename*=UTF-8''%D0%BE%D1%82%D1%87%D0%B5%D1%82.pdf", bytes: pdf(10) },
            { name: '../../etc/secret-plan.pdf', bytes: pdf(11) },
            ...Array.from({ length: 10 }, (_, i) => ({ name: `page-${i + 1}.pdf`, bytes: pdf(20 + i) })),
        ];
        const before = await usage();
        const { outcome, inbound } = await receive(msg({ from: 'ada@files.example', parts }));
        expect(outcome).toBe('REQUEST_CREATED');
        const requestId = inbound.requestId!;

        const listed = await listIntakeRequestAttachments(owner, requestId);
        expect(listed.attachments).toHaveLength(INTAKE_EMAIL_FILES_MAX);
        expect(listed.attachments.map((a) => a.fileName)).toEqual(['отчет.pdf', 'secret-plan.pdf', ...Array.from({ length: 8 }, (_, i) => `page-${i + 1}.pdf`)]);
        expect(listed.attachments.every((a) => a.state === 'checking' && a.createdBy === null && !a.removable && !a.allowable && !a.recheckable)).toBe(true);
        const request = await getIntakeRequest(owner, requestId);
        // 14 parts: 10 kept; the empty one, the large one and the 11th and 12th files not.
        expect(request.attachmentsDropped).toBe(4);

        // Each kept file reserved and staged under its upload's id; nothing else left behind.
        const keptBytes = parts.slice(2, 12).reduce((n, p) => n + p.bytes.length, 0);
        expect((await usage()) - before).toBe(keptBytes);
        const uploads = await prisma.fileUpload.findMany({ where: { tenantId, intakeRequestId: requestId } });
        expect(uploads).toHaveLength(INTAKE_EMAIL_FILES_MAX);
        expect(await stagingNames()).toEqual([]);
        expect(enqueueMock.mock.calls.filter((c) => c[0] === 'file-check')).toHaveLength(INTAKE_EMAIL_FILES_MAX);

        const audit = await prisma.auditLog.findFirst({ where: { tenantId, action: 'INTAKE_REQUEST_RECEIVED', entityId: requestId } });
        const details = JSON.stringify(audit);
        expect(audit!.metadataJson).toMatchObject({ attachmentsKept: 10, attachmentBytes: keptBytes });
        for (const name of ['отчет', 'secret-plan', 'page-1', 'too-big']) expect(details).not.toContain(name);

        // The check promotes them as any upload's.
        expect(await checkQueued()).toEqual(Array(INTAKE_EMAIL_FILES_MAX).fill('CLEAN'));
        const after = await listIntakeRequestAttachments(owner, requestId);
        expect(after.attachments.every((a) => a.state === 'available')).toBe(true);
        expect(await prisma.attachmentSearchVector.count({ where: { attachmentId: { in: after.attachments.map((a) => a.id) } } })).toBe(0);
        await setFileSettings(owner, { maxFileBytes: null, maxWorkspaceBytes: null, attachmentsOn: true, intakeEmailAttachments: true }, (await getFileSettings(owner)).version);
    });

    it("keeps nothing of an unverified sender's email, or of any email while the workspace's switch is off", async () => {
        const uploadsBefore = await prisma.fileUpload.count({ where: { tenantId } });
        const before = await usage();
        const unverified = await receive(msg({ from: 'bob@files.example', verified: false, parts: [{ name: 'a.pdf', bytes: pdf(5) }, { name: 'b.pdf', bytes: pdf(6) }] }));
        expect(unverified.outcome).toBe('REQUEST_CREATED');
        expect((await getIntakeRequest(owner, unverified.inbound.requestId!)).attachmentsDropped).toBe(2);
        expect((await listIntakeRequestAttachments(owner, unverified.inbound.requestId!)).attachments).toEqual([]);

        await setFileSettings(owner, { maxFileBytes: null, maxWorkspaceBytes: null, attachmentsOn: true, intakeEmailAttachments: false }, (await getFileSettings(owner)).version);
        try {
            const off = await receive(msg({ from: 'cat@files.example', parts: [{ name: 'c.pdf', bytes: pdf(7) }] }));
            expect((await getIntakeRequest(owner, off.inbound.requestId!)).attachmentsDropped).toBe(1);
            expect((await listIntakeRequestAttachments(owner, off.inbound.requestId!)).attachments).toEqual([]);
            const audit = await prisma.auditLog.findFirst({ where: { tenantId, action: 'INTAKE_REQUEST_RECEIVED', entityId: off.inbound.requestId! } });
            expect(audit!.metadataJson).toMatchObject({ attachmentsKept: 0, attachmentsOff: 'SWITCH_OFF' });
        } finally {
            await setFileSettings(owner, { maxFileBytes: null, maxWorkspaceBytes: null, attachmentsOn: true, intakeEmailAttachments: true }, (await getFileSettings(owner)).version);
        }
        expect(await prisma.fileUpload.count({ where: { tenantId } })).toBe(uploadsBefore);
        expect(await usage()).toBe(before);
        expect(enqueueMock.mock.calls.filter((c) => c[0] === 'file-check')).toHaveLength(0);
        expect(await stagingNames()).toEqual([]);
    });

    it("adds a follow-up's files to its request", async () => {
        const first = await receive(msg({ from: 'dee@files.example', parts: [{ name: 'one.pdf', bytes: pdf(3) }] }));
        const requestId = first.inbound.requestId!;
        const stored = await prisma.intakeRequest.findUnique({ where: { id: requestId } });
        const reply = `${address.split('@')[0]}+r${stored!.replyToken}@${DOMAIN}`;
        const follow = await receive(msg({ from: 'dee@files.example', parts: [{ name: 'two.png', type: 'image/png', bytes: TINY_PNG }, { name: 'empty.txt', bytes: Buffer.alloc(0) }] }), reply);
        expect(follow.outcome).toBe('FOLLOW_UP_ADDED');
        const names = (await listIntakeRequestAttachments(owner, requestId)).attachments.map((a) => a.fileName);
        expect(names).toEqual(['one.pdf', 'two.png']);
        expect((await getIntakeRequest(owner, requestId)).followUps).toEqual([expect.objectContaining({ attachmentsDropped: 1 })]);
    });

    it("rings the workspace's Owners for a quarantined file, worded as an intake email's, linked to the request", async () => {
        const { inbound } = await receive(msg({ from: 'eve@files.example', parts: [{ name: 'eicar.txt', bytes: Buffer.from(eicarTestString(), 'latin1') }] }));
        expect(await checkQueued()).toEqual(['QUARANTINED']);
        const [held] = (await listIntakeRequestAttachments(owner, inbound.requestId!)).attachments;
        expect(held).toMatchObject({ state: 'held', held: 'quarantined', allowable: false, recheckable: false });
        const file = await prisma.attachment.findUnique({ where: { id: held!.id } });
        const system = await buildTenantSystemJobContext({ tenantId, job: 'file-check' });
        await afterFileCheck(system, file!.storedFileId, 'QUARANTINED');
        const bells = await prisma.notification.findMany({ where: { tenantId, type: 'FILE_QUARANTINED' } });
        expect(bells.map((b) => b.userId)).toEqual([owner.userId]);
        expect(bells[0]!.body).toBe('A file attached to an intake email was quarantined by the malware check. It cannot be downloaded.');
        expect(bells[0]!.body).not.toContain('eicar');
        expect(bells[0]!.linkUrl).toContain(inbound.requestId!);
        await expect(readAttachmentFile(owner, held!.id, 'download', new Date(), intakeFileReads(inbound.requestId!))).rejects.toMatchObject({ status: 403 });
    });

    it('copies the files onto the item on accept, attributed to the triager, searched by name, counted once', async () => {
        const { inbound } = await receive(msg({ from: 'fay@files.example', parts: [{ name: 'quarterly-report.pdf', bytes: pdf(30) }, { name: 'photo.png', type: 'image/png', bytes: TINY_PNG }] }));
        await checkQueued();
        const requestId = inbound.requestId!;
        const before = await usage();
        const request = await getIntakeRequest(member, requestId);
        const accepted = await acceptIntakeRequest(member, requestId, { typeId }, request.version);
        const itemId = accepted.workItemId!;
        const onItem = await listWorkItemAttachments(member, itemId);
        expect(onItem.attachments.map((a) => a.fileName).sort()).toEqual(['photo.png', 'quarterly-report.pdf']);
        expect(onItem.attachments.every((a) => a.state === 'available' && a.createdBy?.id === member.userId)).toBe(true);
        // The same stored files, counted once.
        const requestRows = await prisma.attachment.findMany({ where: { tenantId, intakeRequestId: requestId }, select: { storedFileId: true } });
        const itemRows = await prisma.attachment.findMany({ where: { tenantId, workItemId: itemId }, select: { id: true, storedFileId: true } });
        expect(new Set(itemRows.map((r) => r.storedFileId))).toEqual(new Set(requestRows.map((r) => r.storedFileId)));
        expect(await usage()).toBe(before);
        // The copy on the item is searched by its name; the request's file is not.
        expect(await prisma.attachmentSearchVector.count({ where: { attachmentId: { in: itemRows.map((r) => r.id) } } })).toBe(2);
        const audit = await prisma.auditLog.findFirst({ where: { tenantId, action: 'INTAKE_REQUEST_ACCEPTED', entityId: requestId } });
        expect(audit!.metadataJson).toMatchObject({ attachmentsCopied: 2 });
        // The item's copy is read through the item's route, never through the request's.
        await expect(readAttachmentFile(member, itemRows[0]!.id, 'download', new Date(), intakeFileReads(requestId))).rejects.toMatchObject({ status: 404 });
        expect((await readAttachmentFile(member, itemRows[0]!.id, 'download')).kind).toBe('redirect');
    });

    it('copies the files onto the item or request a request is merged into', async () => {
        const a = (await receive(msg({ from: 'gus@files.example', parts: [{ name: 'a.pdf', bytes: pdf(40) }] }))).inbound.requestId!;
        const b = (await receive(msg({ from: 'hal@files.example', parts: [{ name: 'b.pdf', bytes: pdf(41) }] }))).inbound.requestId!;
        const c = (await receive(msg({ from: 'ivy@files.example', parts: [] }))).inbound.requestId!;
        await mergeIntakeRequest(member, a, { requestId: c }, (await getIntakeRequest(member, a)).version);
        expect((await listIntakeRequestAttachments(member, c)).attachments.map((x) => x.fileName)).toEqual(['a.pdf']);
        const accepted = await acceptIntakeRequest(member, c, { typeId }, (await getIntakeRequest(member, c)).version);
        await mergeIntakeRequest(member, b, { workItemId: accepted.workItemId! }, (await getIntakeRequest(member, b)).version);
        expect((await listWorkItemAttachments(member, accepted.workItemId!)).attachments.map((x) => x.fileName).sort()).toEqual(['a.pdf', 'b.pdf']);
    });

    it("reads a request's files under intake.view and the request's visibility only", async () => {
        const { inbound } = await receive(msg({ from: 'jo@files.example', parts: [{ name: 'r.pdf', bytes: pdf(50) }] }));
        await checkQueued();
        const requestId = inbound.requestId!;
        const [file] = (await listIntakeRequestAttachments(member, requestId)).attachments;
        // A viewer holds no intake key.
        await expect(listIntakeRequestAttachments(viewer, requestId)).rejects.toMatchObject({ status: 403 });
        const read = await readAttachmentFile(member, file!.id, 'download', new Date(), intakeFileReads(requestId));
        expect(read.kind).toBe('redirect');
        expect(read.kind === 'redirect' && read.url).toContain(`/intake/requests/${requestId}/files/${file!.id}/content?token=`);
        // Another request's id with this file: 404.
        const other = (await receive(msg({ from: 'kai@files.example', parts: [] }))).inbound.requestId!;
        await expect(readAttachmentFile(member, file!.id, 'download', new Date(), intakeFileReads(other))).rejects.toMatchObject({ status: 404 });
        // Another workspace's request: 404 to its reader.
        const otherTenant = (await createTenantWithDek({ name: `${TAG}b`, slug: `${TAG}b` })).id;
        const u = await prisma.user.create({ data: { email: `zed-${TAG}@example.test` } });
        await prisma.tenantMembership.create({ data: { tenantId: otherTenant, userId: u.id, role: 'OWNER' } });
        const stranger = makeRequestContext('OWNER', { tenantId: otherTenant, userId: u.id, tenantSlug: `${TAG}b`, requestId: `${TAG}-zed` });
        await expect(listIntakeRequestAttachments(stranger, requestId)).rejects.toMatchObject({ status: 404 });
        await expect(readAttachmentFile(stranger, file!.id, 'download', new Date(), intakeFileReads(requestId))).rejects.toMatchObject({ status: 404 });
    });

    it("takes a request's files with its purge and leaves the item's copies", async () => {
        const { inbound } = await receive(msg({ from: 'lou@files.example', parts: [{ name: 'p.pdf', bytes: pdf(60) }] }));
        await checkQueued();
        const requestId = inbound.requestId!;
        const accepted = await acceptIntakeRequest(member, requestId, { typeId }, (await getIntakeRequest(member, requestId)).version);
        const system = await buildTenantSystemJobContext({ tenantId, job: 'intake-purge' });
        await purgeDecidedRequests(system, new Date(Date.now() + 400 * 86_400_000));
        expect(await prisma.intakeRequest.findUnique({ where: { id: requestId } })).toBeNull();
        expect(await prisma.attachment.count({ where: { tenantId, intakeRequestId: requestId } })).toBe(0);
        expect((await listWorkItemAttachments(member, accepted.workItemId!)).attachments.map((a) => a.fileName)).toEqual(['p.pdf']);
        expect(await stagingNames()).toEqual([]);
        expect((await verifyAuditChain(tenantId)).valid).toBe(true);
    });

    it('a staged upload of an email exists only under its upload id', async () => {
        const { inbound } = await receive(msg({ from: 'max@files.example', parts: [{ name: 's.pdf', bytes: pdf(70) }] }));
        const [upload] = await prisma.fileUpload.findMany({ where: { tenantId, intakeRequestId: inbound.requestId! } });
        await expect(fs.stat(stagedUploadPath(upload!.id))).resolves.toBeTruthy();
        await checkQueued();
    });
});
