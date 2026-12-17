/**
 * Comment by email against a real Postgres (sub-phase 5.4d; owner decisions
 * 714 to 717; docs/porting/maps/5.4.md, "Comment by email"). No real Resend
 * call: the webhook deliveries are signed here with a test secret, Resend's
 * retrieve API is a `global.fetch` fake and the raw `.eml` a `safeFetch` fake.
 *
 *   - out: a comment rings the watchers who chose "Comments on items you
 *     watch" in place of the watched-item bell, and its email carries the
 *     comment's text and a Reply-To of the recipient's comment address for
 *     the item (one address per member and item, reused, stored as a hash);
 *     a Viewer's email has no reply address; the mention email of a comment
 *     carries both, a description's neither; closed, no text, no Reply-To,
 *     no address;
 *   - in: a verified reply from the addressee's own address becomes their
 *     comment (the text above the quoted history, attachments counted, the
 *     audit entries stamped `via: 'email'` with ids only), once per message;
 *     another address, an auto-reply and a member who left post nothing and
 *     ring nobody; an unverified reply, a member who may no longer comment,
 *     an item gone and an empty reply ring the member once, never by email;
 *     the throttle, the closed switch, the sweep and the purge.
 */
import { createHash } from 'node:crypto';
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
import { COMMENT_EMAIL_THROTTLE, processCommentEmail, purgeCommentEmails, sweepCommentEmails } from '@/app-layer/usecases/comment-email';
import { updateMyNotificationPreferences } from '@/app-layer/usecases/notification-preferences';
import { createProject, setProjectArchived } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { createWorkItem, updateWorkItem } from '@/app-layer/usecases/work-item';
import { addComment, addWatcher, listComments } from '@/app-layer/usecases/work-item-collab';
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { verifyAuditChain } from '@/lib/audit';
import { commentTokenHash } from '@/lib/comment-email/token';
import { parseCommentAddress } from '@/lib/intake/email/address';
import { svixSignature } from '@/lib/intake/email/svix';
import { hashForLookup } from '@/lib/security/encryption';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import type { ItemTextDocument } from '@/lib/pages/item-text';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { textOf } from '../helpers/item-text';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `cmail${Date.now().toString(36)}`;
const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'; // pragma: allowlist secret — Svix's published test vector
const AUTHSERV = 'mx.inbound.test';
const DOMAIN = 'in.islestone.cloud';
const DOWNLOAD = 'https://inbound.resend.com/raw/';

interface Message {
    from: string;
    body: string;
    messageId: string;
    verified?: boolean;
    extraHeaders?: string[];
    attachment?: boolean;
}

const messages = new Map<string, Message>();

function eml(m: Message): string {
    const domain = m.from.split('@')[1];
    const head = [
        ...(m.verified ? [`Authentication-Results: ${AUTHSERV}; spf=pass smtp.mailfrom=${domain}; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`] : []),
        `From: Someone <${m.from}>`,
        'Subject: Re: New comment',
        `Message-ID: <${m.messageId}>`,
        ...(m.extraHeaders ?? []),
    ];
    if (!m.attachment) return [...head, 'Content-Type: text/plain; charset=utf-8', '', m.body].join('\r\n');
    return [
        ...head,
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="b1"',
        '',
        '--b1',
        'Content-Type: text/plain; charset=utf-8',
        '',
        m.body,
        '--b1',
        'Content-Type: application/pdf; name="spec.pdf"',
        'Content-Disposition: attachment; filename="spec.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        'JVBERi0xLjQK',
        '--b1--',
        '',
    ].join('\r\n');
}

describeFn('comment by email', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let owner: RequestContext;
    let bea: RequestContext;
    let cy: RequestContext;
    let vic: RequestContext;
    let beaEmail = '';
    let projectId = '';
    let typeId = '';
    let seq = 0;
    const saved = {
        key: process.env.RESEND_API_KEY,
        secret: process.env.RESEND_WEBHOOK_SECRET,
        authserv: process.env.INTAKE_EMAIL_AUTHSERV_ID,
        flag: process.env.EMAIL_COMMENTS,
        intake: process.env.INTAKE_EMAIL,
    };
    const realFetch = global.fetch;
    const fetchSpy = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>();

    beforeAll(async () => {
        process.env.RESEND_API_KEY = 're_test_key';
        process.env.RESEND_WEBHOOK_SECRET = SECRET;
        process.env.INTAKE_EMAIL_AUTHSERV_ID = AUTHSERV;
        delete process.env.EMAIL_COMMENTS;
        delete process.env.INTAKE_EMAIL;
        global.fetch = fetchSpy as unknown as typeof fetch;
        fetchSpy.mockImplementation(async (input) => {
            const id = decodeURIComponent(String(input).split('/emails/receiving/')[1] ?? '');
            const m = messages.get(id);
            if (!m) return new Response('{}', { status: 404 });
            return new Response(JSON.stringify({ id, from: `Someone <${m.from}>`, subject: 'Re: New comment', message_id: `<${m.messageId}>`, text: m.body, download_url: `${DOWNLOAD}${id}?sig=x` }), {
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
        const mk = async (role: 'OWNER' | 'MEMBER' | 'VIEWER', n: string) => {
            const u = await prisma.user.create({ data: { email: `${n.toLowerCase()}-${TAG}@member.example`, name: n } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            return makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-${n}` });
        };
        owner = await mk('OWNER', 'Olive');
        bea = await mk('MEMBER', 'Bea');
        cy = await mk('MEMBER', 'Cy');
        vic = await mk('VIEWER', 'Vic');
        beaEmail = `bea-${TAG}@member.example`;
        const team = await createTeam(owner, { name: 'Core' });
        projectId = (await createProject(owner, { teamId: team.id, name: 'Support', keyPrefix: 'SUP' })).id;
        typeId = (await listWorkItemTypes(owner))[0]!.id;
        // Bea and Vic choose the comment email at once; Cy keeps the defaults.
        for (const who of [bea, vic]) {
            await updateMyNotificationPreferences(who, { rows: [{ type: 'WORK_ITEM_COMMENTED', inApp: true, email: 'IMMEDIATE' }] });
        }
    });

    afterAll(async () => {
        global.fetch = realFetch;
        for (const [k, v] of Object.entries({
            RESEND_API_KEY: saved.key,
            RESEND_WEBHOOK_SECRET: saved.secret,
            INTAKE_EMAIL_AUTHSERV_ID: saved.authserv,
            EMAIL_COMMENTS: saved.flag,
            INTAKE_EMAIL: saved.intake,
        })) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await resetDatabase(prisma);
    });

    beforeEach(() => {
        enqueueMock.mockClear();
        fetchSpy.mockClear();
        safeFetchMock.mockClear();
        delete process.env.EMAIL_COMMENTS;
    });

    /** An item Bea, Cy and Vic watch, with Olive's comment on it, and Bea's outbox row for that comment. */
    async function itemWithComment(text = 'Please check the logs.') {
        const item = await createWorkItem(owner, { projectId, typeId, title: `Item ${++seq}` });
        for (const who of [bea, cy, vic]) await addWatcher(owner, item.id, who.userId);
        const comment = await addComment(owner, item.id, { body: text });
        const mail = await outbox('WORK_ITEM_COMMENTED', bea, `${item.id}:${comment.id}:`);
        return { item, comment, mail };
    }

    function deliver(input: { emailId: string; to: string; from: string; svixId?: string }) {
        const svixId = input.svixId ?? `msg_${TAG}_${++seq}`;
        const ts = String(Math.floor(Date.now() / 1000));
        const body = JSON.stringify({ type: 'email.received', created_at: new Date().toISOString(), data: { email_id: input.emailId, from: input.from, to: [input.to], subject: 'ignored' } });
        return webhookRoute(
            new NextRequest('http://localhost/api/intake/email/resend', {
                method: 'POST',
                body,
                headers: {
                    'content-type': 'application/json',
                    'svix-id': svixId,
                    'svix-timestamp': ts,
                    'svix-signature': `v1,${svixSignature(SECRET, svixId, ts, body)}`,
                    'x-forwarded-for': '198.51.100.9',
                },
            }),
        );
    }

    async function reply(m: Message, to: string) {
        const emailId = `em_${TAG}_${++seq}`;
        messages.set(emailId, m);
        const res = await deliver({ emailId, to, from: m.from });
        expect(res.status).toBe(200);
        const row = await prisma.inboundCommentEmail.findUnique({ where: { emailId } });
        const job = enqueueMock.mock.calls.find((c) => c[0] === 'comment-email-fetch' && (c[1] as { inboundId: string }).inboundId === row?.id);
        const outcome = row && job ? await processCommentEmail(job[1] as { tenantId: string; inboundId: string }) : null;
        return { emailId, row, outcome, settled: row ? await prisma.inboundCommentEmail.findUnique({ where: { id: row.id } }) : null };
    }

    const emailOf = (who: RequestContext) => (who === bea ? beaEmail : `${{ [owner.userId]: 'olive', [cy.userId]: 'cy', [vic.userId]: 'vic' }[who.userId]}-${TAG}@member.example`);
    /** The outbox rows of one type to one person whose entity id starts with `prefix` (the dedupe key names both). */
    const outbox = (type: 'WORK_ITEM_COMMENTED' | 'WORK_ITEM_MENTIONED', who: RequestContext, prefix: string) =>
        prisma.notificationOutbox.findFirst({ where: { tenantId, type, dedupeKey: { startsWith: `${tenantId}:${type}:${hashForLookup(emailOf(who))}:${prefix}` } }, orderBy: { createdAt: 'desc' } });

    const msg = (over: Partial<Message> = {}): Message => ({ from: beaEmail, body: 'Done, see the run.\n\nOn Mon, Olive wrote:\n> Please check the logs.', messageId: `${TAG}-${++seq}@member.example`, verified: true, ...over });
    const notPosted = (userId: string) => prisma.notification.findMany({ where: { tenantId, userId, type: 'EMAIL_COMMENT_NOT_POSTED' } });

    describe('the comment email', () => {
        it("rings the watchers who chose it in place of the watched-item bell, with the text and the person's reply address", async () => {
            const { item, comment, mail } = await itemWithComment();
            expect(mail).not.toBeNull();
            expect(mail!.bodyText).toContain('Please check the logs.');
            expect(mail!.bodyText).toContain('Reply to this email to comment');
            const token = parseCommentAddress(mail!.replyTo!, DOMAIN);
            expect(token).not.toBeNull();
            // One address per member and item, its token stored only as a hash.
            const address = await prisma.emailCommentAddress.findUnique({ where: { tokenHash: commentTokenHash(token!) } });
            expect(address).toMatchObject({ tenantId, userId: bea.userId, workItemId: item.id });
            const [raw] = await prisma.$queryRaw<Array<{ row: string }>>`SELECT row_to_json(a)::text AS row FROM "EmailCommentAddress" a WHERE a."id" = ${address!.id}`;
            expect(raw!.row).not.toContain(token!);
            // Bea's and Vic's bell is the comment's; Cy keeps the watched-item bell.
            const bells = await prisma.notification.findMany({ where: { tenantId, workItemId: item.id }, select: { userId: true, type: true } });
            expect(bells.filter((b) => b.userId === bea.userId).map((b) => b.type)).toEqual(['WORK_ITEM_COMMENTED']);
            expect(bells.filter((b) => b.userId === cy.userId).map((b) => b.type)).toEqual(['WORK_ITEM_WATCH_UPDATE']);
            expect(bells.some((b) => b.userId === owner.userId)).toBe(false);
            // A Viewer's email carries the text but no reply address.
            const vics = await outbox('WORK_ITEM_COMMENTED', vic, `${item.id}:${comment.id}:`);
            expect(vics!.bodyText).toContain('Please check the logs.');
            expect(vics!.replyTo).toBeNull();
            // Cy chose nothing: no email.
            expect(await outbox('WORK_ITEM_COMMENTED', cy, '')).toBeNull();
            // A second comment reuses the address.
            const again = await addComment(owner, item.id, { body: 'And again.' });
            const second = await outbox('WORK_ITEM_COMMENTED', bea, `${item.id}:${again.id}:`);
            expect(second!.replyTo).toBe(mail!.replyTo);
            expect(await prisma.emailCommentAddress.count({ where: { tenantId, userId: bea.userId, workItemId: item.id } })).toBe(1);
        });

        it("the mention email of a comment carries the text and the reply address; a description's neither", async () => {
            const item = await createWorkItem(owner, { projectId, typeId, title: `Mentioned ${++seq}` });
            await addComment(owner, item.id, { body: `Can you look, <@${cy.userId}>?` });
            const mention = await outbox('WORK_ITEM_MENTIONED', cy, `${item.id}:`);
            expect(mention!.bodyText).toContain('Can you look, @Cy?');
            expect(parseCommentAddress(mention!.replyTo!, DOMAIN)).not.toBeNull();
            await updateWorkItem(owner, item.id, { description: `For <@${bea.userId}>` }, (await prisma.workItem.findUnique({ where: { id: item.id } }))!.version);
            const described = await outbox('WORK_ITEM_MENTIONED', bea, `${item.id}:description:`);
            expect(described!.replyTo).toBeNull();
            expect(described!.bodyText).not.toContain('For @Bea');
        });

        it('while comment by email is closed: no text, no reply address, no address minted', async () => {
            process.env.EMAIL_COMMENTS = '0';
            const before = await prisma.emailCommentAddress.count({ where: { tenantId } });
            const { mail } = await itemWithComment('Closed text here.');
            expect(mail!.replyTo).toBeNull();
            expect(mail!.bodyText).not.toContain('Closed text here.');
            expect(await prisma.emailCommentAddress.count({ where: { tenantId } })).toBe(before);
        });
    });

    describe('a reply', () => {
        it("from the addressee's own verified address becomes their comment, once, with ids in its audit entries", async () => {
            const { item, mail } = await itemWithComment();
            const m = msg({ attachment: true });
            const { outcome, settled } = await reply(m, mail!.replyTo!);
            expect(outcome).toBe('POSTED');
            expect(settled).toMatchObject({ status: 'PROCESSED', outcomeCode: null, senderCheck: 'VERIFIED', attachmentsDropped: 1, userId: bea.userId });
            const posted = await prisma.comment.findUnique({ where: { id: settled!.commentId! } });
            expect(posted).toMatchObject({ workItemId: item.id, authorUserId: bea.userId });
            // The text above the quoted history, as a plain string converted by its lines (decision 716).
            const shown = (await listComments(owner, item.id)).items.find((c: { id: string }) => c.id === posted!.id) as { body: ItemTextDocument };
            expect(textOf(shown.body)).toBe('Done, see the run.');
            const audit = await prisma.auditLog.findFirst({ where: { tenantId, action: 'COMMENT_ADDED', entityId: posted!.id } });
            expect(audit!.userId).toBe(bea.userId);
            expect(audit!.detailsJson).toMatchObject({ via: 'email', inboundCommentEmailId: settled!.id, emailCommentAddressId: expect.any(String) });
            expect(JSON.stringify(audit)).not.toMatch(/member\.example|Done, see/);
            expect(await prisma.auditLog.count({ where: { tenantId, action: 'COMMENT_EMAIL_POSTED', entityId: posted!.id } })).toBe(1);
            // The same message again (another delivery): no second comment.
            const again = await reply({ ...m }, mail!.replyTo!);
            expect(again.settled).toMatchObject({ status: 'DROPPED', outcomeCode: 'DUPLICATE' });
            expect(await prisma.comment.count({ where: { workItemId: item.id, authorUserId: bea.userId } })).toBe(1);
            // The job again on the settled row: nothing.
            expect(await processCommentEmail({ tenantId, inboundId: settled!.id })).toBe('SKIPPED');
            expect(await notPosted(bea.userId)).toHaveLength(0);
        });

        it('from another address, or an auto-reply: dropped, and nobody rung', async () => {
            const { mail } = await itemWithComment();
            const before = (await notPosted(bea.userId)).length;
            const other = await reply(msg({ from: `someone-${TAG}@elsewhere.example` }), mail!.replyTo!);
            expect(other.settled).toMatchObject({ status: 'DROPPED', outcomeCode: 'SENDER_MISMATCH', commentId: null });
            const auto = await reply(msg({ extraHeaders: ['Auto-Submitted: auto-replied'] }), mail!.replyTo!);
            expect(auto.settled).toMatchObject({ status: 'DROPPED', outcomeCode: 'AUTO_REPLY' });
            expect((await notPosted(bea.userId)).length).toBe(before);
            // Never an email answer of any kind.
            expect(await prisma.notificationOutbox.count({ where: { tenantId, type: 'INTAKE_RECEIVED_ACK' } })).toBe(0);
        });

        it("unverified, from the member's own address: not posted, one bell, never an email", async () => {
            const { item, mail } = await itemWithComment();
            const { settled } = await reply(msg({ verified: false }), mail!.replyTo!);
            expect(settled).toMatchObject({ status: 'DROPPED', outcomeCode: 'SENDER_UNVERIFIED' });
            const bells = (await notPosted(bea.userId)).filter((b) => b.workItemId === item.id);
            expect(bells).toHaveLength(1);
            expect(bells[0]!.body).toMatch(/could not be verified/);
            expect(bells[0]!.body).not.toContain('Done, see');
        });

        it('an empty reply, a member who may no longer comment, an item gone: not posted, one bell each', async () => {
            const empty = await itemWithComment();
            expect((await reply(msg({ body: '\n> Please check the logs.' }), empty.mail!.replyTo!)).settled).toMatchObject({ outcomeCode: 'NO_CONTENT' });

            const demoted = await itemWithComment();
            await prisma.tenantMembership.update({ where: { tenantId_userId: { tenantId, userId: bea.userId } }, data: { role: 'VIEWER' } });
            try {
                expect((await reply(msg(), demoted.mail!.replyTo!)).settled).toMatchObject({ outcomeCode: 'NOT_ALLOWED' });
            } finally {
                await prisma.tenantMembership.update({ where: { tenantId_userId: { tenantId, userId: bea.userId } }, data: { role: 'MEMBER' } });
            }

            const archivedProject = (await createProject(owner, { teamId: (await prisma.team.findFirstOrThrow({ where: { tenantId } })).id, name: 'Old', keyPrefix: `OLD${seq}` })).id;
            const gone = await createWorkItem(owner, { projectId: archivedProject, typeId, title: 'Soon archived' });
            await addWatcher(owner, gone.id, bea.userId);
            await addComment(owner, gone.id, { body: 'Last word.' });
            const goneMail = await outbox('WORK_ITEM_COMMENTED', bea, `${gone.id}:`);
            await setProjectArchived(owner, archivedProject, true);
            expect((await reply(msg(), goneMail!.replyTo!)).settled).toMatchObject({ outcomeCode: 'ITEM_UNAVAILABLE' });

            const items = [empty.item.id, demoted.item.id, gone.id];
            const bells = (await notPosted(bea.userId)).filter((b) => items.includes(b.workItemId!));
            expect(bells).toHaveLength(3);
            // The item gone is named only as "a work item".
            expect(bells.find((b) => b.workItemId === gone.id)!.body).toMatch(/to a work item could not be posted/);
            expect(await prisma.comment.count({ where: { workItemId: { in: items }, authorUserId: bea.userId } })).toBe(0);
        });

        it('a member who left: their addresses go with the membership, and a reply stores nothing', async () => {
            const u = await prisma.user.create({ data: { email: `dee-${TAG}@member.example`, name: 'Dee' } });
            const membership = await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role: 'MEMBER' } });
            const item = await createWorkItem(owner, { projectId, typeId, title: `Leaving ${++seq}` });
            await addComment(owner, item.id, { body: `For you, <@${u.id}>.` });
            const deeMail = await prisma.notificationOutbox.findFirst({
                where: { tenantId, type: 'WORK_ITEM_MENTIONED', replyTo: { not: null }, dedupeKey: { startsWith: `${tenantId}:WORK_ITEM_MENTIONED:${hashForLookup(`dee-${TAG}@member.example`)}:` } },
            });
            expect(deeMail).not.toBeNull();
            const { removeTenantMember } = await import('@/app-layer/usecases/tenant-admin');
            await removeTenantMember(owner, { membershipId: membership.id });
            expect(await prisma.emailCommentAddress.count({ where: { tenantId, userId: u.id } })).toBe(0);
            const before = await prisma.inboundCommentEmail.count();
            const emailId = `em_${TAG}_left`;
            messages.set(emailId, msg({ from: `dee-${TAG}@member.example` }));
            const res = await deliver({ emailId, to: deeMail!.replyTo!, from: `dee-${TAG}@member.example` });
            expect(res.status).toBe(200);
            expect(await prisma.inboundCommentEmail.count()).toBe(before);
            expect(enqueueMock).not.toHaveBeenCalledWith('comment-email-fetch', expect.anything(), expect.anything());
        });

        it('a closed switch stores nothing; the throttle drops past 30 an hour per address', async () => {
            const { mail } = await itemWithComment();
            process.env.EMAIL_COMMENTS = '0';
            const before = await prisma.inboundCommentEmail.count();
            expect((await deliver({ emailId: `em_${TAG}_closed`, to: mail!.replyTo!, from: beaEmail })).status).toBe(200);
            expect(await prisma.inboundCommentEmail.count()).toBe(before);
            delete process.env.EMAIL_COMMENTS;

            const address = await prisma.emailCommentAddress.findUniqueOrThrow({ where: { tokenHash: commentTokenHash(parseCommentAddress(mail!.replyTo!, DOMAIN)!) } });
            await prisma.inboundCommentEmail.createMany({
                data: Array.from({ length: COMMENT_EMAIL_THROTTLE.addressPerHour }, (_, i) => ({
                    tenantId,
                    addressId: address.id,
                    userId: bea.userId,
                    workItemId: address.workItemId,
                    svixId: `flood-svix-${TAG}-${i}`,
                    emailId: `flood-email-${TAG}-${i}`,
                    status: 'DROPPED' as const,
                    outcomeCode: 'DUPLICATE',
                    settledAt: new Date(),
                })),
            });
            const flooded = await reply(msg(), mail!.replyTo!);
            expect(flooded.row).toMatchObject({ status: 'DROPPED', outcomeCode: 'THROTTLED' });
            expect(flooded.outcome).toBeNull();
        });
    });

    describe('the sweep and the purge', () => {
        it('queues a pending reply whose job was lost, and purges settled replies after 30 days and expired addresses', async () => {
            const ctx = await buildTenantSystemJobContext({ tenantId, tenantSlug: TAG, job: 'test' });
            const { mail } = await itemWithComment();
            const emailId = `em_${TAG}_lost`;
            messages.set(emailId, msg());
            await deliver({ emailId, to: mail!.replyTo!, from: beaEmail });
            const pending = await prisma.inboundCommentEmail.findUniqueOrThrow({ where: { emailId } });
            enqueueMock.mockClear();
            expect((await sweepCommentEmails(ctx, new Date(Date.now() + 20 * 60_000))).requeued).toBeGreaterThanOrEqual(1);
            expect(enqueueMock).toHaveBeenCalledWith('comment-email-fetch', { tenantId, inboundId: pending.id }, { jobId: `comment-email-${pending.id}-0` });

            const later = new Date(Date.now() + 91 * 86_400_000);
            const r = await purgeCommentEmails(ctx, later);
            expect(r.replies).toBeGreaterThan(0);
            expect(r.addresses).toBeGreaterThan(0);
            expect(await prisma.inboundCommentEmail.count({ where: { tenantId, status: { not: 'PENDING' } } })).toBe(0);
            expect(await prisma.inboundCommentEmail.count({ where: { id: pending.id } })).toBe(1);
            expect(await prisma.emailCommentAddress.count({ where: { tenantId, expiresAt: { lte: later } } })).toBe(0);
            const entry = await prisma.auditLog.findFirst({ where: { tenantId, action: 'EMAIL_COMMENTS_PURGED' } });
            expect(entry!.detailsJson).toMatchObject({ category: 'data_lifecycle', operation: 'purged' });
        });

        it('keeps the audit chain whole', async () => {
            expect((await verifyAuditChain(tenantId)).valid).toBe(true);
        });
    });

    it('the token in an address is never what the database holds', () => {
        const token = 'abcdefghjkmnpqrstuvw';
        expect(commentTokenHash(token)).toBe(createHash('sha256').update(token).digest('hex'));
    });
});
