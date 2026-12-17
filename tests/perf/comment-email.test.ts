/**
 * Comment by email on the seeded database (sub-phase 5.4d; owner decision
 * 758; docs/porting/maps/5.4.md, "Performance"; docs/performance.md,
 * "Comment by email (5.4d)").
 *
 * Three measurements against the seed's comment addresses and replies
 * (`scripts/seed-scale/comment-email.ts`), as the heavy member:
 *
 *   1. Statements per delivery of the webhook's comment branch: a signed
 *      Resend delivery to the heavy member's address, through the real
 *      route handler (the address by its token's hash, the throttles, the
 *      reply's row); the queue is replaced, as it issues no SQL.
 *   2. Statements per run of the fetch job (`processCommentEmail`) that
 *      posts a reply as the member's comment, beside a comment posted
 *      through the comment route for comparison (the map's "the comment's
 *      plus 4").
 *   3. `comment-email-reply`, the map's latency scenario: the job's time to
 *      post a reply, sampled here because the job is not an HTTP request the
 *      latency harness can drive (it runs in the worker, and reads the
 *      message from Resend's pinned hosts, replaced here by a canned
 *      answer). Reported, never judged: the map names no budget, and H5
 *      sets it. A run that posted nothing fails, as a harness scenario that
 *      measured nothing does.
 *
 * The statement counts are settled as `statements.test.ts` settles them
 * (decision 558). The posted comments stay on the seeded item, as the
 * statements suite's created items do.
 */
import * as fs from 'node:fs';

import { NextRequest } from 'next/server';
import type { PrismaClient } from '@prisma/client';

import type { RequestContext } from '@/app-layer/types';

const getTenantCtxMock = jest.fn<Promise<RequestContext>, [unknown, unknown]>();
jest.mock('@/app-layer/context', () => ({
    getTenantCtx: (params: unknown, req: unknown) => getTenantCtxMock(params, req),
}));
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
import { POST as commentRoute } from '@/app/api/t/[tenantSlug]/work-items/[workItemId]/comments/route';
import { __awaitAuditFlushesInFlight, flushAllAuditStreams } from '@/app-layer/events/audit-stream';
import { processCommentEmail } from '@/app-layer/usecases/comment-email';
import { commentTokenFor, resetCommentTokenKeyForTests } from '@/lib/comment-email/token';
import { commentAddress } from '@/lib/intake/email/address';
import { svixSignature } from '@/lib/intake/email/svix';
import { prisma } from '@/lib/prisma';
import { clearTenantPreviousDekCache, getTenantDek, getTenantPreviousDek } from '@/lib/security/tenant-key-manager';

import { directClient, loadPerfWorld, type PerfWorld } from './perf-world';

const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'; // pragma: allowlist secret — Svix's published test vector
const AUTHSERV = 'mx.inbound.perf';
const DOMAIN = 'in.islestone.cloud';
const DOWNLOAD = 'https://inbound.resend.com/raw/';
/** Repetitions per statement count: the count is the mean, which must be a whole number. */
const RUNS = 5;
/** The latency scenario's samples, after two warm-ups. */
const SAMPLES = Number(process.env.PERF_COMMENT_EMAIL_SAMPLES || 30);

/**
 * The statement budgets (docs/performance.md, "Comment by email (5.4d)"): the counts the first fresh 10k seed
 * measured; a budget only goes down.
 */
export const COMMENT_EMAIL_STATEMENT_BUDGETS = {
    webhook: 11,
    job: 45,
} as const;

const RUN = Date.now().toString(36);
let seq = 0;
const messages = new Map<string, { from: string; messageId: string }>();

function eml(m: { from: string; messageId: string }): string {
    const domain = m.from.split('@')[1];
    return [
        `Authentication-Results: ${AUTHSERV}; spf=pass smtp.mailfrom=${domain}; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`,
        `From: Member <${m.from}>`,
        'Subject: Re: New comment',
        `Message-ID: <${m.messageId}>`,
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Checked, it is fixed in the next build.\r\n\r\nOn Mon, someone wrote:\r\n> Please check the logs.',
    ].join('\r\n');
}

function percentile(sorted: number[], p: number): number {
    return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

describe(`comment by email on the seeded database (PERF_SHAPE=${process.env.PERF_SHAPE || '10k'})`, () => {
    let direct: PrismaClient;
    let world: PerfWorld;
    let heavyEmail = '';
    let address = '';
    const measured: Array<{ name: string; perRequest: number; budget: number | null }> = [];
    let latency: { samples: number; p50: number; p95: number; max: number } | null = null;
    const realFetch = global.fetch;
    const saved = {
        key: process.env.RESEND_API_KEY,
        secret: process.env.RESEND_WEBHOOK_SECRET,
        authserv: process.env.INTAKE_EMAIL_AUTHSERV_ID,
        flag: process.env.EMAIL_COMMENTS,
    };

    async function settle(): Promise<void> {
        await flushAllAuditStreams();
        clearTenantPreviousDekCache(world.tenantId);
        await getTenantPreviousDek(world.tenantId);
        await getTenantDek(world.tenantId);
    }

    async function statementsSinceReset(): Promise<number> {
        const rows = await direct.$queryRawUnsafe<Array<{ calls: bigint | null }>>(
            `SELECT sum(s."calls") AS "calls" FROM pg_stat_statements s
              WHERE s."dbid" = (SELECT oid FROM pg_database WHERE datname = current_database()) AND s."query" NOT ILIKE '%pg_stat_statements%'`,
        );
        return Number(rows[0]!.calls ?? 0);
    }

    /** Run `fn` RUNS times after one warm-up, each its own settled window; the statements per run. */
    async function statementsPer(fn: (run: number) => Promise<void>): Promise<number> {
        await fn(-1);
        let total = 0;
        for (let run = 0; run < RUNS; run++) {
            await settle();
            await direct.$queryRawUnsafe('SELECT pg_stat_statements_reset()');
            await fn(run);
            await __awaitAuditFlushesInFlight();
            total += await statementsSinceReset();
        }
        await flushAllAuditStreams();
        return total / RUNS;
    }

    /** A signed delivery of a new message to the heavy member's address; the reply's row id. */
    async function deliver(): Promise<string> {
        const emailId = `perf_em_${RUN}_${++seq}`;
        const svixId = `msg_perf_${RUN}_${seq}`;
        messages.set(emailId, { from: heavyEmail, messageId: `perf-${RUN}-${seq}@seed.invalid` });
        const ts = String(Math.floor(Date.now() / 1000));
        const body = JSON.stringify({ type: 'email.received', created_at: new Date().toISOString(), data: { email_id: emailId, from: heavyEmail, to: [address], subject: 'ignored' } });
        const res = await webhookRoute(
            new NextRequest('http://localhost/api/intake/email/resend', {
                method: 'POST',
                body,
                headers: { 'content-type': 'application/json', 'svix-id': svixId, 'svix-timestamp': ts, 'svix-signature': `v1,${svixSignature(SECRET, svixId, ts, body)}`, 'x-forwarded-for': '198.51.100.9' },
            }),
        );
        expect(res.status).toBe(200);
        const row = await direct.inboundCommentEmail.findUnique({ where: { emailId }, select: { id: true, status: true } });
        expect({ emailId, status: row?.status }).toEqual({ emailId, status: 'PENDING' });
        return row!.id;
    }

    /** A pending reply written on the direct connection (never measured), as the webhook leaves it. */
    async function pendingReply(): Promise<string> {
        const emailId = `perf_em_${RUN}_${++seq}`;
        messages.set(emailId, { from: heavyEmail, messageId: `perf-${RUN}-${seq}@seed.invalid` });
        const row = await direct.inboundCommentEmail.create({
            data: { tenantId: world.tenantId, addressId: world.commentAddressId, userId: world.heavyUserId, workItemId: world.commentAddressItemId, svixId: `msg_perf_${RUN}_${seq}`, emailId },
            select: { id: true },
        });
        return row.id;
    }

    beforeAll(async () => {
        process.env.RESEND_API_KEY = 're_perf_key';
        process.env.RESEND_WEBHOOK_SECRET = SECRET;
        process.env.INTAKE_EMAIL_AUTHSERV_ID = AUTHSERV;
        process.env.EMAIL_COMMENTS = '1';
        resetCommentTokenKeyForTests();
        global.fetch = (async (input: RequestInfo | URL) => {
            const id = decodeURIComponent(String(input).split('/emails/receiving/')[1] ?? '');
            const m = messages.get(id);
            if (!m) return new Response('{}', { status: 404 });
            return new Response(JSON.stringify({ id, from: `Member <${m.from}>`, subject: 'Re: New comment', message_id: `<${m.messageId}>`, download_url: `${DOWNLOAD}${id}?sig=x` }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        }) as typeof fetch;
        safeFetchMock.mockImplementation(async (url) => {
            const m = messages.get(url.slice(DOWNLOAD.length).split('?')[0]!);
            return m ? new Response(eml(m), { status: 200 }) : new Response('', { status: 404 });
        });
        direct = directClient();
        const ext = await direct.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM pg_extension WHERE extname = 'pg_stat_statements'`);
        if (Number(ext[0]!.n) === 0) throw new Error('perf: pg_stat_statements is not installed (scripts/ci-postgres.sh --pg-stat-statements)');
        world = await loadPerfWorld(direct);
        heavyEmail = `member003@${world.slug}.seed.invalid`;
        address = commentAddress(commentTokenFor(world.commentAddressId), DOMAIN);
        getTenantCtxMock.mockImplementation(async () => ({ ...world.ctx, requestId: `perf-${Math.random()}` }));
    }, 600_000);

    afterAll(async () => {
        global.fetch = realFetch;
        for (const [k, v] of Object.entries({ RESEND_API_KEY: saved.key, RESEND_WEBHOOK_SECRET: saved.secret, INTAKE_EMAIL_AUTHSERV_ID: saved.authserv, EMAIL_COMMENTS: saved.flag })) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        // The replies this suite received, so a second run's throttles start where the seed left them.
        await direct?.inboundCommentEmail.deleteMany({ where: { tenantId: world?.tenantId, emailId: { startsWith: `perf_em_${RUN}_` } } });
        await direct?.$disconnect();
        await prisma.$disconnect();
        const lines = [
            `### Comment by email (${world?.shape ?? '?'})`,
            '',
            '| Measurement | Statements | Budget |',
            '|---|---:|---:|',
            ...measured.map((m) => `| ${m.name} | ${m.perRequest} | ${m.budget ?? '(reported)'} |`),
            '',
            latency ? `\`comment-email-reply\` (the job, reported): n=${latency.samples} p50=${latency.p50} ms p95=${latency.p95} ms max=${latency.max} ms` : '`comment-email-reply`: not measured',
            '',
        ];
        if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
        process.stdout.write(`${lines.join('\n')}\n`);
        if (process.env.PERF_REPORT_DIR) {
            fs.mkdirSync(process.env.PERF_REPORT_DIR, { recursive: true });
            fs.writeFileSync(`${process.env.PERF_REPORT_DIR}/comment-email.json`, JSON.stringify({ statements: measured, latency }, null, 2));
        }
    });

    it(`the webhook's comment branch: at most ${COMMENT_EMAIL_STATEMENT_BUDGETS.webhook} statements a delivery`, async () => {
        const perRequest = await statementsPer(async () => {
            await deliver();
        });
        measured.push({ name: "webhook: a delivery to a comment address", perRequest, budget: COMMENT_EMAIL_STATEMENT_BUDGETS.webhook });
        expect(enqueueMock.mock.calls.filter((c) => c[0] === 'comment-email-fetch').length).toBe(RUNS + 1);
        expect({ perRequest, whole: Number.isInteger(perRequest) }).toEqual({ perRequest, whole: true });
        expect({ perRequest, withinBudget: perRequest <= COMMENT_EMAIL_STATEMENT_BUDGETS.webhook }).toEqual({ perRequest, withinBudget: true });
    });

    it(`the fetch job posting a reply: at most ${COMMENT_EMAIL_STATEMENT_BUDGETS.job} statements a run, beside a comment through its route`, async () => {
        const ids: string[] = [];
        for (let i = 0; i <= RUNS; i++) ids.push(await pendingReply());
        const outcomes: string[] = [];
        const perRun = await statementsPer(async (run) => {
            outcomes.push(await processCommentEmail({ tenantId: world.tenantId, inboundId: ids[run + 1]! }));
        });
        expect(outcomes).toEqual(Array(RUNS + 1).fill('POSTED'));
        const viaRoute = await statementsPer(async () => {
            const res = await commentRoute(
                new NextRequest(`http://localhost/api/t/${world.slug}/work-items/${world.commentAddressItemId}/comments`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.9' },
                    body: JSON.stringify({ body: 'Checked, it is fixed in the next build.' }),
                }),
                { params: Promise.resolve({ tenantSlug: world.slug, workItemId: world.commentAddressItemId }) },
            );
            expect(res.status).toBeLessThan(300);
        });
        measured.push({ name: 'job: a reply posted as a comment', perRequest: perRun, budget: COMMENT_EMAIL_STATEMENT_BUDGETS.job });
        measured.push({ name: 'for comparison: a comment through its route', perRequest: viaRoute, budget: null });
        expect({ perRun, whole: Number.isInteger(perRun) }).toEqual({ perRun, whole: true });
        expect({ perRun, withinBudget: perRun <= COMMENT_EMAIL_STATEMENT_BUDGETS.job }).toEqual({ perRun, withinBudget: true });
    });

    it('comment-email-reply: the job posts every sampled reply (its time reported, not judged)', async () => {
        const times: number[] = [];
        for (let i = 0; i < SAMPLES + 2; i++) {
            const id = await pendingReply();
            const started = performance.now();
            const outcome = await processCommentEmail({ tenantId: world.tenantId, inboundId: id });
            const ms = performance.now() - started;
            expect({ i, outcome }).toEqual({ i, outcome: 'POSTED' });
            if (i >= 2) times.push(ms);
        }
        const sorted = [...times].sort((a, b) => a - b);
        latency = { samples: sorted.length, p50: Math.round(percentile(sorted, 50)), p95: Math.round(percentile(sorted, 95)), max: Math.round(sorted.at(-1)!) };
        expect(latency.samples).toBe(SAMPLES);
    }, 600_000);
});
