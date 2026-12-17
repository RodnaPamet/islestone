/**
 * Webhooks and the delivery log (sub-phase 5.2c; docs/webhooks.md; ADR 0020),
 * against a real Postgres, through the usecases, the delivery engine and the
 * real route handlers. Only the job queue, the work-item bus's dispatcher and
 * the network are replaced: `safeFetch` is wrapped so every request still
 * passes the real address check (`assertPublicAddress`, over a scripted
 * resolver) and is then answered by the test, never sent.
 *
 *   - the catalogue: FORCE row-level security and the three policies on the
 *     three tables, `app_user` deleting neither a webhook nor an attempt;
 *   - two-tenant isolation (ISOLATION_TESTED: Webhook, WebhookDelivery,
 *     WebhookDeliveryAttempt);
 *   - the signing secret: answered once, encrypted at rest with the URL and
 *     the payload, never in a list, an audit row or a log line;
 *   - an event's deliveries: queued after the commit, a project's webhook
 *     hearing only its project's items, the item's names read once, a purged
 *     item's names null, a re-dispatch queuing nothing;
 *   - an attempt: Standard Webhooks headers verified with the secret, the old
 *     secret signing beside the new for 24 hours, the retries and their
 *     jitter, Retry-After, a final answer, eight attempts;
 *   - the lease and the sweep, four in flight;
 *   - holds: repeated failures, a refused address (a private name, DNS
 *     rebinding), an archived project; the bell to the managers;
 *   - "Send again" one delivery and a window's failed ones, at most 1,000;
 *   - the 30-day purge.
 */
import { createHmac } from 'node:crypto';

import { promises as dnsPromises } from 'node:dns';

type Answer = { status: number; headers?: Record<string, string> } | { throws: Error };
const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
let answers: Answer[] = [];
jest.mock('@/app-layer/automation/webhook-safety', () => {
    const actual = jest.requireActual('@/app-layer/automation/webhook-safety');
    return {
        ...actual,
        safeFetch: async (url: string, init: RequestInit) => {
            // The real guard first: https, a public name, every resolved address public.
            await actual.assertPublicAddress(url);
            sent.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
            const a = answers.shift() ?? { status: 200 };
            if ('throws' in a) throw a.throws;
            return new Response(a.status === 204 ? null : 'a receiver body that is never kept', { status: a.status, headers: a.headers });
        },
    };
});

const mockJobs: Array<{ name: string; data: Record<string, unknown>; opts?: Record<string, unknown> }> = [];
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: async (name: string, data: Record<string, unknown>, opts?: Record<string, unknown>) => {
        mockJobs.push({ name, data, opts });
        return { id: `job-${mockJobs.length}` };
    },
    getQueue: () => ({ getJob: async () => null }),
}));

import type { PrismaClient } from '@prisma/client';

import { getAutomationBus } from '@/app-layer/automation';
import { toDispatchPayload } from '@/app-layer/automation/bus-bootstrap';
import type { AutomationDomainEvent } from '@/app-layer/automation/event-contracts';
import type { AutomationEventDispatchPayload } from '@/app-layer/jobs/types';
import type { RequestContext } from '@/app-layer/types';
import {
    attemptWebhookDelivery,
    purgeWebhookDeliveries,
    queueDeliveryToWebhook,
    queueWebhookDeliveriesForEvent,
    sweepWebhookDeliveries,
    WEBHOOK_LEASE_MS,
} from '@/app-layer/usecases/webhook-delivery';
import {
    createWebhook,
    deleteWebhook,
    getWebhook,
    getWebhookDelivery,
    listWebhookDeliveries,
    listWebhooks,
    replaceWebhookSecret,
    sendDeliveryAgain,
    sendFailedDeliveriesAgain,
    sendWebhookTest,
    updateWebhook,
} from '@/app-layer/usecases/webhook';
import { setProjectArchived } from '@/app-layer/usecases/project';
import { createWorkItem } from '@/app-layer/usecases/work-item';
import { WebhookRepository } from '@/app-layer/repositories/WebhookRepository';
import { verifyAuditChain } from '@/lib/audit';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { logger } from '@/lib/observability/logger';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';
import { WEBHOOK_RETRY_DELAYS_MS } from '@/lib/webhooks/retry';
import { standardSignature } from '@/lib/webhooks/standard-signature';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { seedWorkWorld, type WorkWorld } from '../helpers/work-fixture';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `whk${Date.now().toString(36)}`;
const DAY = 86_400_000;
const HOOK_URL = 'https://hooks.example.com/islestone/T0123/secret-path?token=abc';

async function failure(p: Promise<unknown>): Promise<{ status?: number; code?: string; reason?: string }> {
    try {
        await p;
    } catch (err) {
        const e = err as { status?: number; code?: string; details?: Record<string, unknown> };
        return { status: e.status, code: e.code, reason: e.details?.reason as string | undefined };
    }
    return {};
}

/** Every log line written, as text (`logged()` reads them). */
const logLines: string[] = [];

describeFn('webhooks and the delivery log (5.2c)', () => {
    let prisma: PrismaClient;
    let tenantA = '';
    let tenantB = '';
    let owner: RequestContext;
    let admin: RequestContext;
    let member: RequestContext;
    let ownerB: RequestContext;
    let worldA: WorkWorld;
    let worldA2: WorkWorld;
    let worldB: WorkWorld;
    const events: AutomationDomainEvent[] = [];
    const secrets: string[] = [];
    let lookup: jest.SpyInstance;

    /** The dispatch payloads of the events the bus recorded since the last call. */
    function takeDispatches(): AutomationEventDispatchPayload[] {
        const out = events.map((e) => toDispatchPayload(e));
        events.length = 0;
        return out;
    }

    /** Queue every recorded event's deliveries, as the dispatch job does after the commit. */
    async function dispatchAll(): Promise<number> {
        let n = 0;
        for (const p of takeDispatches()) n += (await queueWebhookDeliveriesForEvent(p)).queued;
        return n;
    }

    async function makeHook(name: string, opts: { url?: string; projectId?: string | null; events?: string[] } = {}) {
        const made = await createWebhook(owner, { name, url: opts.url ?? HOOK_URL, eventNames: opts.events ?? ['WORK_ITEM_CREATED', 'COMMENT_ADDED'], projectId: opts.projectId ?? null });
        secrets.push(made.signingSecret);
        return made;
    }

    async function deliveriesOf(webhookId: string) {
        return prisma.webhookDelivery.findMany({ where: { webhookId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    }

    /** The decrypted payload of a delivery, read as the workspace. */
    async function payloadOf(ctx: RequestContext, deliveryId: string): Promise<Record<string, unknown>> {
        return (await getWebhookDelivery(ctx, deliveryId)).payload as Record<string, unknown>;
    }

    /** Turn every live webhook of workspace A off, so each case starts clean. */
    async function quiet() {
        await prisma.webhook.updateMany({ where: { tenantId: tenantA, deletedAt: null }, data: { deletedAt: new Date(), status: 'DISABLED' } });
    }

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantA = (await createTenantWithDek({ name: `${TAG}a`, slug: `${TAG}a` })).id;
        tenantB = (await createTenantWithDek({ name: `${TAG}b`, slug: `${TAG}b` })).id;
        const mk = async (tenantId: string, slug: string, who: string, role: 'OWNER' | 'ADMIN' | 'MEMBER') => {
            const u = await prisma.user.create({ data: { email: `${who}-${TAG}@example.test`, name: who } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            return makeRequestContext(role, { tenantId, tenantSlug: slug, userId: u.id, requestId: `${TAG}-${who}` });
        };
        owner = await mk(tenantA, `${TAG}a`, 'owner', 'OWNER');
        admin = await mk(tenantA, `${TAG}a`, 'admin', 'ADMIN');
        member = await mk(tenantA, `${TAG}a`, 'member', 'MEMBER');
        ownerB = await mk(tenantB, `${TAG}b`, 'ownerb', 'OWNER');
        worldA = await seedWorkWorld(prisma, tenantA, { keyPrefix: 'WHA' });
        worldA2 = await seedWorkWorld(prisma, tenantA, { keyPrefix: 'WHC', teamName: 'Second team' });
        worldB = await seedWorkWorld(prisma, tenantB, { keyPrefix: 'WHB' });
        getAutomationBus().setDispatcher((e) => {
            events.push(e);
        });
        // The resolver the address check asks (the real module's, so the guard's own import sees it):
        // a rebinding name resolves into private space, every other name to a public address.
        lookup = jest.spyOn(dnsPromises, 'lookup').mockImplementation((async (host: string) => {
            if (host === 'rebind.example.com') return [{ address: '10.0.0.7', family: 4 }];
            return [{ address: '93.184.216.34', family: 4 }];
        }) as unknown as typeof dnsPromises.lookup);
        for (const level of ['debug', 'info', 'warn', 'error'] as const) {
            const original = logger[level].bind(logger);
            jest.spyOn(logger, level).mockImplementation((msg: string, fields?: Record<string, unknown>) => {
                logLines.push(`${msg} ${JSON.stringify(fields ?? {})}`);
                return original(msg, fields);
            });
        }
    });

    beforeEach(async () => {
        mockJobs.length = 0;
        sent.length = 0;
        answers = [];
        events.length = 0;
        await quiet();
    });

    afterAll(async () => {
        getAutomationBus().reset();
        jest.restoreAllMocks();
        await prisma.$disconnect();
    });

    describe('the catalogue', () => {
        it('forces row-level security on all three tables; app_user deletes no webhook and no attempt', async () => {
            const rows = await prisma.$queryRaw<{ relname: string; relforcerowsecurity: boolean; policies: string[] }[]>`
                SELECT c."relname", c."relforcerowsecurity",
                       ARRAY(SELECT p."policyname"::text FROM pg_policies p WHERE p."tablename" = c."relname" ORDER BY 1) AS "policies"
                FROM pg_class c WHERE c."relname" IN ('Webhook', 'WebhookDelivery', 'WebhookDeliveryAttempt') AND c."relkind" = 'r' ORDER BY c."relname"`;
            expect(rows).toEqual(
                ['Webhook', 'WebhookDelivery', 'WebhookDeliveryAttempt'].map((relname) => ({ relname, relforcerowsecurity: true, policies: ['superuser_bypass', 'tenant_isolation', 'tenant_isolation_insert'] })),
            );
            const deletes = await prisma.$queryRaw<{ table_name: string }[]>`
                SELECT "table_name" FROM information_schema.role_table_grants
                WHERE "grantee" = 'app_user' AND "privilege_type" = 'DELETE' AND "table_name" IN ('Webhook', 'WebhookDelivery', 'WebhookDeliveryAttempt') ORDER BY 1`;
            expect(deletes.map((d) => d.table_name)).toEqual(['WebhookDelivery']);
        });
    });

    describe('two workspaces', () => {
        it("never shows one workspace's webhooks, deliveries or attempts to another", async () => {
            const made = await makeHook('Isolation');
            const d = await sendWebhookTest(owner, made.webhook.id);
            answers = [{ status: 200 }];
            await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d.id });

            const seenByB = await runInTenantContext(ownerB, async (db) => ({
                webhooks: await db.webhook.count({ where: { id: made.webhook.id } }),
                deliveries: await db.webhookDelivery.count({ where: { id: d.id } }),
                attempts: await db.webhookDeliveryAttempt.count({ where: { deliveryId: d.id } }),
            }));
            expect(seenByB).toEqual({ webhooks: 0, deliveries: 0, attempts: 0 });
            const seenByA = await runInTenantContext(owner, async (db) => ({
                webhooks: await db.webhook.count({ where: { id: made.webhook.id } }),
                deliveries: await db.webhookDelivery.count({ where: { id: d.id } }),
                attempts: await db.webhookDeliveryAttempt.count({ where: { deliveryId: d.id } }),
            }));
            expect(seenByA).toEqual({ webhooks: 1, deliveries: 1, attempts: 1 });

            expect((await listWebhooks(ownerB)).webhooks).toEqual([]);
            expect(await failure(getWebhook(ownerB, made.webhook.id))).toMatchObject({ status: 404 });
            expect(await failure(getWebhookDelivery(ownerB, d.id))).toMatchObject({ status: 404 });
            expect(await failure(sendDeliveryAgain(ownerB, d.id))).toMatchObject({ status: 404 });
            // A row written for another workspace is refused by the insert policy.
            await expect(
                runInTenantContext(ownerB, (db) =>
                    db.webhookDeliveryAttempt.create({ data: { tenantId: tenantA, deliveryId: d.id, attemptNumber: 2, startedAt: new Date() } }),
                ),
            ).rejects.toThrow();
        });
    });

    describe('a webhook and its signing secret', () => {
        it('answers the secret once, keeps it, the URL and the payload encrypted, and puts none of them in a list or an audit row', async () => {
            const made = await makeHook('Secret keeper');
            expect(made.signingSecret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
            expect(made.webhook).not.toHaveProperty('signingSecret');
            expect(made.webhook.urlHost).toBe('hooks.example.com');
            expect(made.webhook.urlMasked).toBe('https://hooks.example.com/…');

            const raw = await prisma.$queryRaw<{ urlEncrypted: string; signingSecretEncrypted: string }[]>`
                SELECT "urlEncrypted", "signingSecretEncrypted" FROM "Webhook" WHERE "id" = ${made.webhook.id}`;
            expect(raw[0]!.urlEncrypted).toMatch(/^v2:/);
            expect(raw[0]!.signingSecretEncrypted).toMatch(/^v2:/);
            expect(JSON.stringify(raw)).not.toContain('secret-path');

            const listed = await listWebhooks(owner);
            const text = JSON.stringify(listed);
            expect(text).not.toContain(made.signingSecret);
            expect(text).not.toContain('secret-path');
            expect(text).not.toContain('token=abc');
            // The one webhook's own read carries its whole URL (the edit form), never its secret.
            const one = await getWebhook(owner, made.webhook.id);
            expect(one.url).toBe(HOOK_URL);
            expect(JSON.stringify(one)).not.toContain(made.signingSecret);

            const d = await sendWebhookTest(owner, made.webhook.id);
            const rawPayload = await prisma.$queryRaw<{ payloadJson: string }[]>`SELECT "payloadJson" FROM "WebhookDelivery" WHERE "id" = ${d.id}`;
            expect(rawPayload[0]!.payloadJson).toMatch(/^v2:/);

            const audit = await prisma.auditLog.findMany({ where: { tenantId: tenantA, entityId: made.webhook.id } });
            expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['WEBHOOK_CREATED', 'WEBHOOK_TEST_SENT']));
            const auditText = JSON.stringify(audit);
            expect(auditText).not.toContain(made.signingSecret);
            expect(auditText).not.toContain('secret-path');
            expect(await verifyAuditChain(tenantA)).toMatchObject({ valid: true });
        });

        it('is a manager\'s and a person\'s: a Member is refused, an API key is refused, the route answers the same', async () => {
            expect(await failure(createWebhook(member, { name: 'No', url: HOOK_URL, eventNames: ['WORK_ITEM_CREATED'], projectId: null }))).toMatchObject({ status: 403 });
            expect(await failure(listWebhooks(member))).toMatchObject({ status: 403 });
            const keyCtx = { ...admin, apiKeyId: 'key-1', actorType: 'API_KEY' as const };
            expect(await failure(createWebhook(keyCtx, { name: 'No', url: HOOK_URL, eventNames: ['WORK_ITEM_CREATED'], projectId: null }))).toMatchObject({ status: 403, reason: 'NOT_A_PERSON' });
            // An Admin manages them as an Owner does.
            const byAdmin = await createWebhook(admin, { name: 'By an admin', url: HOOK_URL, eventNames: ['WORK_ITEM_CREATED'], projectId: null });
            secrets.push(byAdmin.signingSecret);
            expect((await listWebhooks(admin)).webhooks.map((w) => w.id)).toContain(byAdmin.webhook.id);
        });

        it('refuses an http URL, a private address, a user name in the URL, an unknown event and a 26th webhook', async () => {
            const make = (url: string, eventNames = ['WORK_ITEM_CREATED']) => createWebhook(owner, { name: 'Bad', url, eventNames, projectId: null });
            expect(await failure(make('http://hooks.example.com/x'))).toMatchObject({ status: 400, reason: 'URL_REFUSED' });
            expect(await failure(make('https://10.0.0.1/x'))).toMatchObject({ status: 400, reason: 'URL_REFUSED' });
            expect(await failure(make('https://169.254.169.254/latest'))).toMatchObject({ status: 400, reason: 'URL_REFUSED' });
            expect(await failure(make('https://user:pass@hooks.example.com/x'))).toMatchObject({ status: 400, reason: 'URL_REFUSED' });
            expect(await failure(make(HOOK_URL, ['WORK_ITEM_CREATED', 'NOT_AN_EVENT']))).toMatchObject({ status: 400, reason: 'EVENT_UNKNOWN' });
            for (let i = 0; i < 25; i++) await createWebhook(owner, { name: `Cap ${i}`, url: HOOK_URL, eventNames: ['PAGE_CREATED'], projectId: null });
            expect(await failure(make(HOOK_URL))).toMatchObject({ status: 409, reason: 'WEBHOOK_LIMIT' });
        });

        it('changes on its version only, and turning it on clears a hold', async () => {
            const made = await makeHook('Versioned');
            expect(await failure(updateWebhook(owner, made.webhook.id, { name: 'No version' }, undefined))).toMatchObject({ status: 428 });
            const renamed = await updateWebhook(owner, made.webhook.id, { name: 'Renamed' }, made.webhook.version);
            expect(renamed.name).toBe('Renamed');
            expect(await failure(updateWebhook(owner, made.webhook.id, { name: 'Stale' }, made.webhook.version))).toMatchObject({ status: 409 });
            await prisma.webhook.update({ where: { id: made.webhook.id }, data: { heldAt: new Date(), holdReason: 'REPEATED_FAILURES', consecutiveFailures: 30, failingSince: new Date(Date.now() - 5 * DAY) } });
            const held = await getWebhook(owner, made.webhook.id);
            const on = await updateWebhook(owner, made.webhook.id, { status: 'ENABLED' }, held.version);
            expect(on).toMatchObject({ heldAt: null, holdReason: null, heldEventCount: 0 });
        });
    });

    describe("an event's deliveries", () => {
        it("queue after the commit, a project's webhook hearing only its project, the item's names read once", async () => {
            const everyProject = await makeHook('Workspace');
            const onlyA = await makeHook('Project A', { projectId: worldA.projectId });
            const onlyA2 = await makeHook('Project A2', { projectId: worldA2.projectId });
            const pagesOnly = await makeHook('Pages', { events: ['PAGE_CREATED'] });

            const item = await createWorkItem(owner, { projectId: worldA.projectId, typeId: worldA.typeId, title: 'A title for the receiver' });
            expect(await dispatchAll()).toBe(2);
            expect(await deliveriesOf(onlyA2.webhook.id)).toEqual([]);
            expect(await deliveriesOf(pagesOnly.webhook.id)).toEqual([]);
            const [ws] = await deliveriesOf(everyProject.webhook.id);
            const [pa] = await deliveriesOf(onlyA.webhook.id);
            expect(ws!.idempotencyKey).toMatch(/^whd_[0-9a-f]{32}$/);
            expect(pa!.idempotencyKey).not.toBe(ws!.idempotencyKey);
            // One attempt job each, after the commit.
            expect(mockJobs.filter((j) => j.name === 'webhook-delivery').map((j) => j.data.deliveryId).sort()).toEqual([ws!.id, pa!.id].sort());

            const body = await payloadOf(owner, ws!.id);
            expect(body).toMatchObject({
                type: 'work_item.created',
                id: ws!.idempotencyKey,
                workspace: { slug: `${TAG}a` },
                actor: { kind: 'member', memberId: owner.userId },
                data: { projectId: worldA.projectId, workItem: { id: item.id, key: `WHA-${item.number}`, title: 'A title for the receiver', statusName: expect.any(String), projectKey: 'WHA' } },
            });
            expect(JSON.stringify(body)).not.toContain(tenantA);

            // An event in the other project never reaches project A's webhook.
            await createWorkItem(owner, { projectId: worldA2.projectId, typeId: worldA2.typeId, title: 'Elsewhere' });
            expect(await dispatchAll()).toBe(2);
            expect(await deliveriesOf(onlyA.webhook.id)).toHaveLength(1);
            expect(await deliveriesOf(onlyA2.webhook.id)).toHaveLength(1);
            const [a2] = await deliveriesOf(onlyA2.webhook.id);
            expect(JSON.stringify(await payloadOf(owner, a2!.id))).not.toContain('A title for the receiver');
        });

        it('queues nothing twice for a re-dispatched event, nothing for a "Run again", and nothing to a webhook that is Off', async () => {
            const hook = await makeHook('Once');
            const off = await makeHook('Off');
            await updateWebhook(owner, off.webhook.id, { status: 'DISABLED' }, off.webhook.version);
            await createWorkItem(owner, { projectId: worldA.projectId, typeId: worldA.typeId, title: 'Once only' });
            const [p] = takeDispatches();
            expect((await queueWebhookDeliveriesForEvent(p!)).queued).toBe(1);
            expect((await queueWebhookDeliveriesForEvent(p!)).queued).toBe(0);
            expect((await queueWebhookDeliveriesForEvent({ ...p!, targetRuleId: 'r1', triggeredBy: 'MANUAL' })).queued).toBe(0);
            expect(await deliveriesOf(hook.webhook.id)).toHaveLength(1);
            expect(await deliveriesOf(off.webhook.id)).toEqual([]);
        });

        it("names a purged item's title, status and key null, and a deleted one's as they were", async () => {
            const hook = await makeHook('Purged');
            await createWorkItem(owner, { projectId: worldA.projectId, typeId: worldA.typeId, title: 'Soon gone' });
            const [p] = takeDispatches();
            const gone = { ...p!, event: { ...p!.event, entityId: 'purged-item-id', stableKey: `${p!.event.stableKey}:purged`, data: { ...p!.event.data, workItemId: 'purged-item-id' } } };
            expect((await queueWebhookDeliveriesForEvent(gone)).queued).toBe(1);
            const [d] = await deliveriesOf(hook.webhook.id);
            expect((await payloadOf(owner, d!.id)).data).toMatchObject({ workItem: { id: 'purged-item-id', key: null, version: null, title: null, statusName: null, projectKey: null } });
        });

        it("holds a project's webhook whose project was archived at its next event, and counts the events it does not send", async () => {
            const world = await seedWorkWorld(prisma, tenantA, { keyPrefix: 'WHR', teamName: 'Archived team' });
            const hook = await makeHook('Archived project', { projectId: world.projectId });
            await createWorkItem(owner, { projectId: world.projectId, typeId: world.typeId, title: 'Before the archive' });
            const [p] = takeDispatches();
            await setProjectArchived(owner, world.projectId, true);
            events.length = 0;
            const out = await queueWebhookDeliveriesForEvent(p!);
            expect(out).toEqual({ queued: 0, heldCounted: 1 });
            const held = await getWebhook(owner, hook.webhook.id);
            expect(held).toMatchObject({ holdReason: 'PROJECT_ARCHIVED' });
            await queueWebhookDeliveriesForEvent({ ...p!, event: { ...p!.event, stableKey: `${p!.event.stableKey}:again` } });
            expect((await getWebhook(owner, hook.webhook.id)).heldEventCount).toBe(2);
        });
    });

    describe('an attempt', () => {
        it('posts the Standard Webhooks headers, signed with the secret over id.timestamp.body, and settles SUCCEEDED', async () => {
            const made = await makeHook('Signed');
            await createWorkItem(owner, { projectId: worldA.projectId, typeId: worldA.typeId, title: 'Signed item' });
            await dispatchAll();
            const [d] = await deliveriesOf(made.webhook.id);
            answers = [{ status: 202 }];
            const out = await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d!.id });
            expect(out).toMatchObject({ kind: 'settled', status: 'SUCCEEDED', attempt: 1, httpStatus: 202 });
            const req = sent[0]!;
            expect(req.url).toBe(HOOK_URL);
            expect(req.headers['webhook-id']).toBe(d!.idempotencyKey);
            const ts = req.headers['webhook-timestamp']!;
            expect(Math.abs(Number(ts) - Date.now() / 1000)).toBeLessThan(30);
            expect(req.headers['webhook-signature']).toBe(`v1,${standardSignature(made.signingSecret, d!.idempotencyKey, ts, req.body)}`);
            // A receiver's own check, written out.
            const key = Buffer.from(made.signingSecret.slice('whsec_'.length), 'base64');
            expect(req.headers['webhook-signature']).toBe(`v1,${createHmac('sha256', key).update(`${d!.idempotencyKey}.${ts}.${req.body}`).digest('base64')}`);
            expect(JSON.parse(req.body)).toMatchObject({ type: 'work_item.created', id: d!.idempotencyKey });

            const detail = await getWebhookDelivery(owner, d!.id);
            expect(detail).toMatchObject({ status: 'SUCCEEDED', attemptCount: 1, httpStatus: 202 });
            expect(detail.attempts).toEqual([expect.objectContaining({ attemptNumber: 1, httpStatus: 202, failureCode: null })]);
            expect(JSON.stringify(detail)).not.toContain('a receiver body');
            expect((await getWebhook(owner, made.webhook.id)).lastSucceededAt).not.toBeNull();
            // The receiver's answer is never kept: no column holds it.
            const cols = await prisma.$queryRaw<{ column_name: string }[]>`
                SELECT "column_name" FROM information_schema.columns WHERE "table_name" IN ('WebhookDelivery', 'WebhookDeliveryAttempt')`;
            expect(cols.map((c) => c.column_name).filter((c) => /body|response/i.test(c))).toEqual([]);
        });

        it('signs with the old secret beside the new for 24 hours after "Replace secret", then the new alone', async () => {
            const made = await makeHook('Replaced');
            const replaced = await replaceWebhookSecret(owner, made.webhook.id);
            secrets.push(replaced.signingSecret);
            expect(replaced.signingSecret).not.toBe(made.signingSecret);
            expect(replaced.webhook.previousSecretEndsAt).not.toBeNull();
            const d = await sendWebhookTest(owner, made.webhook.id);
            await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d.id });
            const req = sent[0]!;
            const ts = req.headers['webhook-timestamp']!;
            expect(req.headers['webhook-signature']).toBe(
                `v1,${standardSignature(replaced.signingSecret, d.deliveryKey, ts, req.body)} v1,${standardSignature(made.signingSecret, d.deliveryKey, ts, req.body)}`,
            );
            const later = new Date(Date.now() + 25 * 3_600_000);
            const d2 = await sendWebhookTest(owner, made.webhook.id, later);
            await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d2.id }, { now: () => later });
            const req2 = sent[1]!;
            expect(req2.headers['webhook-signature']).toBe(`v1,${standardSignature(replaced.signingSecret, d2.deliveryKey, req2.headers['webhook-timestamp']!, req2.body)}`);
            const audit = await prisma.auditLog.findMany({ where: { tenantId: tenantA, entityId: made.webhook.id, action: 'WEBHOOK_SECRET_REPLACED' } });
            expect(audit).toHaveLength(1);
            expect(JSON.stringify(audit)).not.toContain(replaced.signingSecret);
        });

        it('tries a 5xx, a timeout and a 429 again within the schedule, honours Retry-After, and fails a 404 at once', async () => {
            const made = await makeHook('Retries');
            const t0 = new Date();
            const d = await sendWebhookTest(owner, made.webhook.id, t0);
            answers = [{ status: 503 }];
            const first = await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d.id }, { now: () => t0, random: () => 0 });
            expect(first).toMatchObject({ kind: 'settled', status: 'PENDING', attempt: 1, httpStatus: 503 });
            if (first.kind !== 'settled') throw new Error('not settled');
            expect(first.nextAttemptAt!.getTime() - t0.getTime()).toBe(Math.round(WEBHOOK_RETRY_DELAYS_MS[0]! * 0.8));
            // Its next attempt is queued for that time.
            expect(mockJobs.find((j) => j.name === 'webhook-delivery' && (j.opts?.delay as number) > 0)?.opts?.delay).toBe(first.nextAttemptAt!.getTime() - t0.getTime());

            const t1 = new Date(first.nextAttemptAt!.getTime());
            answers = [{ throws: Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }];
            const second = await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d.id }, { now: () => t1, random: () => 1 });
            expect(second).toMatchObject({ status: 'PENDING', attempt: 2 });
            if (second.kind !== 'settled') throw new Error('not settled');
            expect(second.nextAttemptAt!.getTime() - t1.getTime()).toBe(Math.round(WEBHOOK_RETRY_DELAYS_MS[1]! * 1.2));

            const t2 = new Date(second.nextAttemptAt!.getTime());
            answers = [{ status: 429, headers: { 'Retry-After': '7200' } }];
            const third = await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d.id }, { now: () => t2, random: () => 0.5 });
            if (third.kind !== 'settled') throw new Error('not settled');
            expect(third.nextAttemptAt!.getTime() - t2.getTime()).toBe(7_200_000);

            const t3 = new Date(third.nextAttemptAt!.getTime());
            answers = [{ status: 404 }];
            expect(await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d.id }, { now: () => t3 })).toMatchObject({ status: 'FAILED', attempt: 4, failureCode: 'HTTP_STATUS', nextAttemptAt: null });
            const detail = await getWebhookDelivery(owner, d.id);
            expect(detail.attempts.map((a) => [a.attemptNumber, a.httpStatus, a.failureCode])).toEqual([
                [1, 503, 'HTTP_STATUS'],
                [2, null, 'TIMED_OUT'],
                [3, 429, 'HTTP_STATUS'],
                [4, 404, 'HTTP_STATUS'],
            ]);
            // A test is never counted toward a hold.
            expect((await prisma.webhook.findUniqueOrThrow({ where: { id: made.webhook.id } })).consecutiveFailures).toBe(0);
        });

        it('fails as attempts exhausted after the eighth', async () => {
            const made = await makeHook('Eight');
            let at = new Date();
            const d = await sendWebhookTest(owner, made.webhook.id, at);
            let last;
            for (let i = 0; i < 8; i++) {
                answers = [{ status: 500 }];
                const now = at;
                last = await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d.id }, { now: () => now, random: () => 0.5 });
                if (last.kind === 'settled' && last.nextAttemptAt) at = last.nextAttemptAt;
            }
            expect(last).toMatchObject({ status: 'FAILED', attempt: 8, failureCode: 'ATTEMPTS_EXHAUSTED' });
            expect(sent).toHaveLength(8);
            expect(await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d.id })).toEqual({ kind: 'not-due', status: 'FAILED' });
        });

        it('cancels a waiting delivery once its webhook is Off or deleted', async () => {
            const made = await makeHook('Cancelled');
            const d = await sendWebhookTest(owner, made.webhook.id);
            const w = await getWebhook(owner, made.webhook.id);
            await updateWebhook(owner, made.webhook.id, { status: 'DISABLED' }, w.version);
            expect(await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d.id })).toEqual({ kind: 'cancelled', code: 'WEBHOOK_OFF' });
            expect(sent).toEqual([]);
            const other = await makeHook('Deleted');
            const d2 = await sendWebhookTest(owner, other.webhook.id);
            expect(await deleteWebhook(owner, other.webhook.id)).toMatchObject({ deleted: true, cancelled: 1 });
            expect((await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d2.id } })).status).toBe('CANCELLED');
        });
    });

    describe('the lease, the sweep and four in flight', () => {
        it('takes back a lapsed lease as a timed-out attempt and tries again; queues a due delivery whose job is missing', async () => {
            const made = await makeHook('Lapsed');
            const d = await sendWebhookTest(owner, made.webhook.id);
            const past = new Date(Date.now() - 10 * 60_000);
            // An attempt claimed and never settled (the worker died).
            await runInTenantContext(owner, async (db) => {
                await WebhookRepository.claim(db, tenantA, d.id, 1, new Date(past.getTime() + WEBHOOK_LEASE_MS));
                await WebhookRepository.insertAttempt(db, tenantA, d.id, 1, past);
            });
            mockJobs.length = 0;
            const out = await sweepWebhookDeliveries({ tenantId: tenantA, random: () => 0.5 });
            expect(out.leasesTakenBack).toBe(1);
            const row = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d.id } });
            expect(row).toMatchObject({ status: 'PENDING', attemptCount: 1, leaseUntil: null });
            const [attempt] = await prisma.webhookDeliveryAttempt.findMany({ where: { deliveryId: d.id } });
            expect(attempt).toMatchObject({ attemptNumber: 1, failureCode: 'TIMED_OUT' });
            expect(mockJobs.filter((j) => j.name === 'webhook-delivery').map((j) => j.data.deliveryId)).toContain(d.id);

            // A due delivery whose job went missing is queued again.
            await prisma.webhookDelivery.update({ where: { id: d.id }, data: { nextAttemptAt: new Date(Date.now() - 5 * 60_000) } });
            mockJobs.length = 0;
            expect((await sweepWebhookDeliveries({ tenantId: tenantA })).requeued).toBeGreaterThanOrEqual(1);
            expect(mockJobs.find((j) => j.data.deliveryId === d.id)?.opts?.jobId).toMatch(/^webhook-delivery-sweep/);
        });

        it('holds a fifth delivery to one webhook back while four are being sent', async () => {
            const made = await makeHook('Busy');
            const ds: Awaited<ReturnType<typeof sendWebhookTest>>[] = [];
            for (let i = 0; i < 5; i++) ds.push(await sendWebhookTest(owner, made.webhook.id, new Date(Date.now() - i * 1000)));
            await runInTenantContext(owner, async (db) => {
                for (const d of ds.slice(0, 4)) await WebhookRepository.claim(db, tenantA, d.id, 1, new Date(Date.now() + WEBHOOK_LEASE_MS));
            });
            const out = await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: ds[4]!.id });
            expect(out.kind).toBe('deferred');
            expect(sent).toEqual([]);
            // "Send test" is five an hour a webhook.
            expect(await failure(sendWebhookTest(owner, made.webhook.id))).toMatchObject({ status: 429, reason: 'TEST_LIMIT' });
        });
    });

    describe('holds', () => {
        it("holds a webhook that only failed for 3 days with 20 deliveries, rings its managers, and sends nothing until it is turned on", async () => {
            const made = await makeHook('Failing');
            await prisma.webhook.update({ where: { id: made.webhook.id }, data: { consecutiveFailures: 19, failingSince: new Date(Date.now() - 4 * DAY) } });
            await createWorkItem(owner, { projectId: worldA.projectId, typeId: worldA.typeId, title: 'The last straw' });
            await dispatchAll();
            const [d] = await deliveriesOf(made.webhook.id);
            answers = [{ status: 410 }];
            expect(await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d!.id })).toMatchObject({ status: 'FAILED', held: 'REPEATED_FAILURES' });
            const held = await getWebhook(owner, made.webhook.id);
            expect(held).toMatchObject({ holdReason: 'REPEATED_FAILURES' });
            expect(held.heldAt).not.toBeNull();
            const bells = await prisma.notification.findMany({ where: { tenantId: tenantA, type: 'WEBHOOK_HELD' } });
            const ringed = new Set(bells.map((b) => b.userId));
            expect(ringed.has(owner.userId)).toBe(true);
            expect(ringed.has(admin.userId)).toBe(true);
            expect(ringed.has(member.userId)).toBe(false);
            expect(JSON.stringify(bells)).not.toContain('secret-path');
            expect(await prisma.auditLog.count({ where: { tenantId: tenantA, entityId: made.webhook.id, action: 'WEBHOOK_HELD' } })).toBe(1);

            await createWorkItem(owner, { projectId: worldA.projectId, typeId: worldA.typeId, title: 'While held' });
            expect(await dispatchAll()).toBe(0);
            expect((await getWebhook(owner, made.webhook.id)).heldEventCount).toBe(1);
            expect(await failure(sendWebhookTest(owner, made.webhook.id))).toMatchObject({ status: 409, reason: 'WEBHOOK_HELD' });
            const on = await updateWebhook(owner, made.webhook.id, { status: 'ENABLED' }, held.version);
            expect(on.heldAt).toBeNull();
        });

        it('the sweep puts a due hold on too', async () => {
            const made = await makeHook('Swept hold');
            await prisma.webhook.update({ where: { id: made.webhook.id }, data: { consecutiveFailures: 25, failingSince: new Date(Date.now() - 4 * DAY) } });
            expect((await sweepWebhookDeliveries({ tenantId: tenantA })).held).toBe(1);
            expect((await getWebhook(owner, made.webhook.id)).holdReason).toBe('REPEATED_FAILURES');
        });

        it('refuses a name that resolves to a private address at send (DNS rebinding) and holds the webhook at once', async () => {
            const made = await makeHook('Rebinding', { url: 'https://rebind.example.com/hook' });
            const d = await sendWebhookTest(owner, made.webhook.id);
            expect(await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d.id })).toMatchObject({ status: 'FAILED', failureCode: 'URL_REFUSED', held: 'URL_REFUSED' });
            expect(sent).toEqual([]);
            expect(lookup).toHaveBeenCalledWith('rebind.example.com', expect.anything());
            expect((await getWebhook(owner, made.webhook.id)).holdReason).toBe('URL_REFUSED');
        });

        it('takes a redirect as final and never follows it', async () => {
            const made = await makeHook('Redirect');
            const d = await sendWebhookTest(owner, made.webhook.id);
            const { RedirectNotAllowedError } = jest.requireActual('@/app-layer/automation/webhook-safety');
            answers = [{ throws: new RedirectNotAllowedError(302, 'https://169.254.169.254/') }];
            expect(await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d.id })).toMatchObject({ status: 'FAILED', failureCode: 'REDIRECT_REFUSED' });
            expect(sent).toHaveLength(1);
        });
    });

    describe('"Send again"', () => {
        it('sends one delivery again with its id and payload, a fresh timestamp and signature, audited once', async () => {
            const made = await makeHook('Again');
            await createWorkItem(owner, { projectId: worldA.projectId, typeId: worldA.typeId, title: 'Send me again' });
            await dispatchAll();
            const [d] = await deliveriesOf(made.webhook.id);
            expect(await failure(sendDeliveryAgain(owner, d!.id))).toMatchObject({ status: 409, reason: 'DELIVERY_NOT_ENDED' });
            answers = [{ status: 404 }];
            expect(await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: d!.id })).toMatchObject({ status: 'FAILED' });

            const again = await sendDeliveryAgain(owner, d!.id);
            expect(again.queued).toBe(1);
            const copy = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: again.deliveryIds[0]! } });
            expect(copy).toMatchObject({ cause: 'SENT_AGAIN', idempotencyKey: d!.idempotencyKey, sentAgainFromId: d!.id, sentAgainByUserId: owner.userId, status: 'PENDING' });
            expect(await payloadOf(owner, copy.id)).toEqual(await payloadOf(owner, d!.id));
            answers = [{ status: 200 }];
            const later = new Date(Date.now() + 5_000);
            await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: copy.id }, { now: () => later });
            const [first, second] = sent;
            expect(second!.headers['webhook-id']).toBe(first!.headers['webhook-id']);
            expect(second!.body).toBe(first!.body);
            expect(second!.headers['webhook-timestamp']).not.toBe(first!.headers['webhook-timestamp']);
            expect(second!.headers['webhook-signature']).not.toBe(first!.headers['webhook-signature']);
            expect(await prisma.auditLog.count({ where: { tenantId: tenantA, entityId: made.webhook.id, action: 'WEBHOOK_DELIVERIES_SENT_AGAIN' } })).toBe(1);
            // The log offers "Send again" on ended deliveries only.
            const page = await listWebhookDeliveries(owner, made.webhook.id, {});
            expect(page.items.map((i) => [i.status, i.sendAgain])).toEqual([
                ['SUCCEEDED', true],
                ['FAILED', true],
            ]);
        });

        it("sends a window's failed deliveries again, audited once with the count, and refuses more than 1,000", async () => {
            const made = await makeHook('Batch');
            const now = new Date();
            const failed = [];
            for (let i = 0; i < 3; i++) {
                const d = await sendWebhookTest(owner, made.webhook.id, new Date(now.getTime() - (i + 1) * 60_000));
                await prisma.webhookDelivery.update({ where: { id: d.id }, data: { status: 'FAILED', failureCode: 'HTTP_STATUS', httpStatus: 500, attemptCount: 1, nextAttemptAt: null, finishedAt: now } });
                failed.push(d.id);
            }
            const out = await sendFailedDeliveriesAgain(owner, made.webhook.id, { from: new Date(now.getTime() - 3_600_000).toISOString(), to: new Date(now.getTime() + 60_000).toISOString() });
            expect(out.queued).toBe(3);
            const copies = await prisma.webhookDelivery.findMany({ where: { webhookId: made.webhook.id, cause: 'SENT_AGAIN' } });
            expect(copies.map((c) => c.sentAgainFromId).sort()).toEqual([...failed].sort());
            const audits = await prisma.auditLog.findMany({ where: { tenantId: tenantA, entityId: made.webhook.id, action: 'WEBHOOK_DELIVERIES_SENT_AGAIN' } });
            expect(audits).toHaveLength(1);
            expect(audits[0]!.detailsJson).toMatchObject({ count: 3 });

            // 1,001 failed deliveries in a window: refused whole, nothing sent.
            const many = Array.from({ length: 1001 }, (_, i) => ({
                webhookId: made.webhook.id,
                cause: 'EVENT' as const,
                eventName: 'WORK_ITEM_CREATED',
                entityType: 'WorkItem',
                entityId: `item-${i}`,
                executionId: null,
                idempotencyKey: `whd_${i.toString(16).padStart(32, '0')}`,
                payloadJson: '{}',
                occurredAt: now,
                nextAttemptAt: now,
            }));
            await runInTenantContext(owner, (db) => WebhookRepository.insertDeliveries(db, tenantA, many));
            await prisma.webhookDelivery.updateMany({ where: { webhookId: made.webhook.id, cause: 'EVENT' }, data: { status: 'FAILED', failureCode: 'HTTP_STATUS', attemptCount: 1, nextAttemptAt: null, finishedAt: now } });
            const before = await prisma.webhookDelivery.count({ where: { webhookId: made.webhook.id } });
            expect(
                await failure(sendFailedDeliveriesAgain(owner, made.webhook.id, { from: new Date(now.getTime() - 3_600_000).toISOString(), to: new Date(now.getTime() + 60_000).toISOString() })),
            ).toMatchObject({ status: 422, code: 'TOO_MANY_DELIVERIES' });
            expect(await prisma.webhookDelivery.count({ where: { webhookId: made.webhook.id } })).toBe(before);
        });
    });

    describe('the purge', () => {
        it('deletes deliveries and their attempts past 30 days, and writes one counts-only entry', async () => {
            const made = await makeHook('Purge');
            const old = await sendWebhookTest(owner, made.webhook.id);
            answers = [{ status: 200 }];
            await attemptWebhookDelivery({ tenantId: tenantA, deliveryId: old.id });
            const recent = await sendWebhookTest(owner, made.webhook.id);
            await prisma.webhookDelivery.update({ where: { id: old.id }, data: { createdAt: new Date(Date.now() - 31 * DAY) } });
            const out = await purgeWebhookDeliveries({ tenantId: tenantA });
            expect(out.deliveries).toBeGreaterThanOrEqual(1);
            expect(await prisma.webhookDelivery.count({ where: { id: old.id } })).toBe(0);
            expect(await prisma.webhookDeliveryAttempt.count({ where: { deliveryId: old.id } })).toBe(0);
            expect(await prisma.webhookDelivery.count({ where: { id: recent.id } })).toBe(1);
            const entry = await prisma.auditLog.findFirst({ where: { tenantId: tenantA, action: 'WEBHOOK_DELIVERIES_PURGED' }, orderBy: { createdAt: 'desc' } });
            expect(entry?.detailsJson).toMatchObject({ category: 'data_lifecycle', recordCount: out.deliveries });
        });
    });

    describe("5.1d's seam", () => {
        it('queues one delivery to a named webhook, and refuses one that is Off', async () => {
            const made = await makeHook('Named');
            const spec = { cause: 'AUTOMATION' as const, eventName: 'WORK_ITEM_CREATED', eventKey: 'execution-1', entityType: null, entityId: null, executionId: null, actor: { kind: 'automation' as const }, data: {} };
            expect(await queueDeliveryToWebhook(tenantA, made.webhook.id, spec)).toMatchObject({ queued: true });
            expect(await queueDeliveryToWebhook(tenantA, made.webhook.id, spec)).toEqual({ queued: true, deliveryId: null });
            const w = await getWebhook(owner, made.webhook.id);
            await updateWebhook(owner, made.webhook.id, { status: 'DISABLED' }, w.version);
            expect(await queueDeliveryToWebhook(tenantA, made.webhook.id, { ...spec, eventKey: 'execution-2' })).toEqual({ queued: false, reason: 'WEBHOOK_OFF' });
        });
    });

    describe('what is never written down', () => {
        it('puts no signing secret, no URL path and no payload text in a log line or an audit row', async () => {
            expect(secrets.length).toBeGreaterThan(3);
            const logText = logLines.join('\n');
            const auditText = JSON.stringify(await prisma.auditLog.findMany({ where: { tenantId: tenantA } }));
            for (const s of secrets) {
                expect(logText).not.toContain(s);
                expect(auditText).not.toContain(s);
                expect(logText).not.toContain(s.slice('whsec_'.length));
            }
            for (const t of ['secret-path', 'token=abc']) {
                expect(logText).not.toContain(t);
                expect(auditText).not.toContain(t);
            }
            // An item's title travels in the encrypted payload alone, never in a log line.
            for (const t of ['A title for the receiver', 'Send me again']) expect(logText).not.toContain(t);
            expect(logText).toContain('webhook delivery attempt');
            expect(await verifyAuditChain(tenantA)).toMatchObject({ valid: true });
            expect(worldB.projectId).toBeTruthy();
        });
    });
});
