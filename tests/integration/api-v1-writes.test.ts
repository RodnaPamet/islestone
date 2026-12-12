/**
 * v1 writes and idempotent requests (sub-phase 5.2b; docs/porting/maps/5.2.md,
 * "The public API", "Shapes" and "The model"; ADR 0020; owner decisions 642,
 * 643 and 645), against a real Postgres, through the real route handlers:
 *
 *   - `ApiIdempotentRequest`: FORCE row-level security with the three
 *     policies, its grants, its CHECKs, two-tenant isolation
 *     (ISOLATION_TESTED), the body's hash and an encrypted answer stored,
 *     never the value or the body;
 *   - `Idempotency-Key`: the same request replays (one item made), a
 *     different one is 422, one in flight 409, an error releases the value,
 *     an expired value is new again, values are per key, a bad value is 400,
 *     other methods ignore it; the hourly purge;
 *   - versions: 428 for a title without `If-Match`, 409 `VERSION_CONFLICT` on
 *     a stale one, `ETag` the version;
 *   - field sets: 400 `FIELD_SET_UNMET` and `FIELD_HIDDEN` on a create and a
 *     change;
 *   - a person-only act refused for a key's context, and v1 naming no
 *     estimate;
 *   - the audit entry says the write came through the key;
 *   - a key's comment mentions its people, who watch;
 *   - a status changed alone, labels replaced, another person's comment
 *     refused, a body above the cap 413.
 */
import type { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';

import { processApiIdempotencyPurge } from '@/app-layer/jobs/api-idempotency-purge';
import type { RequestContext } from '@/app-layer/types';
import { createApiKey } from '@/app-layer/usecases/api-keys';
import { beginIdempotentRequest, finishIdempotentRequest, hashIdempotentRequest } from '@/app-layer/usecases/api-idempotency';
import { setTypeField } from '@/app-layer/usecases/field-set';
import { createLabel } from '@/app-layer/usecases/label';
import { createWorkItem } from '@/app-layer/usecases/work-item';
import { markWorkItemAnswer } from '@/app-layer/usecases/work-item-answer';
import { addComment } from '@/app-layer/usecases/work-item-collab';
import { PATCH as patchComment } from '@/app/api/v1/work-items/[workItemId]/comments/[commentId]/route';
import { POST as postComment } from '@/app/api/v1/work-items/[workItemId]/comments/route';
import { PUT as putLabels } from '@/app/api/v1/work-items/[workItemId]/labels/route';
import { PATCH as patchWorkItem } from '@/app/api/v1/work-items/[workItemId]/route';
import { POST as postWorkItem } from '@/app/api/v1/work-items/route';
import { verifyAuditChain } from '@/lib/audit';
import { verifyApiKey } from '@/lib/auth/api-key-auth';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { seedWorkWorld, type WorkWorld } from '../helpers/work-fixture';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `v1x${Date.now().toString(36)}`;
const HOUR = 60 * 60 * 1000;

type Handler<P> = (req: NextRequest, ctx: { params: Promise<P> }) => Promise<Response>;

interface Sent {
    status: number;
    body: Record<string, unknown>;
    headers: Headers;
}

async function send<P extends Record<string, string>>(
    handler: Handler<P>,
    method: string,
    path: string,
    secret: string,
    opts: { params?: P; body?: unknown; raw?: string; headers?: Record<string, string> } = {},
): Promise<Sent> {
    const raw = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
    const headers: Record<string, string> = { authorization: `Bearer ${secret}`, ...(raw !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers };
    const res = await handler(new NextRequest(`http://localhost${path}`, { method, headers, ...(raw !== undefined ? { body: raw } : {}) }), {
        params: Promise.resolve((opts.params ?? {}) as P),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, headers: res.headers };
}

const code = (r: Sent) => (r.body.error as { code?: string } | undefined)?.code ?? (r.body.code as string | undefined);
const reasonOf = (r: Sent): string | undefined => ((r.body.error as { details?: { reason?: string } } | undefined)?.details?.reason ?? (r.body.details as { reason?: string } | undefined)?.reason);
const why = (r: Sent) => reasonOf(r) ?? code(r);

async function failure(p: Promise<unknown>): Promise<{ status?: number; reason?: string }> {
    try {
        await p;
    } catch (err) {
        const e = err as { status?: number; details?: Record<string, unknown> };
        return { status: e.status, reason: e.details?.reason as string | undefined };
    }
    return {};
}

describeFn('v1 writes and idempotent requests (5.2b)', () => {
    let prisma: PrismaClient;
    let tenantA = '';
    let tenantB = '';
    let owner: RequestContext;
    let member: RequestContext;
    let ownerB: RequestContext;
    let world: WorkWorld;
    let strictTypeId = '';
    let secret = '';
    let secret2 = '';
    let secretB = '';
    let keyCtx: RequestContext;

    const createBody = (title: string, extra: Record<string, unknown> = {}) => ({ projectId: world.projectId, typeId: world.typeId, title, ...extra });

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantA = (await createTenantWithDek({ name: `${TAG}a`, slug: `${TAG}a` })).id;
        tenantB = (await createTenantWithDek({ name: `${TAG}b`, slug: `${TAG}b` })).id;
        const mk = async (tenantId: string, slug: string, who: string, role: 'OWNER' | 'MEMBER') => {
            const u = await prisma.user.create({ data: { email: `${who}-${TAG}@example.test`, name: who } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            return makeRequestContext(role, { tenantId, tenantSlug: slug, userId: u.id, requestId: `${TAG}-${who}` });
        };
        owner = await mk(tenantA, `${TAG}a`, 'owner', 'OWNER');
        member = await mk(tenantA, `${TAG}a`, 'member', 'MEMBER');
        ownerB = await mk(tenantB, `${TAG}b`, 'ownerb', 'OWNER');
        world = await seedWorkWorld(prisma, tenantA, { keyPrefix: 'VXA' });
        await seedWorkWorld(prisma, tenantB, { keyPrefix: 'VXB' });
        strictTypeId = (await prisma.workItemType.create({ data: { tenantId: tenantA, name: 'Strict', sortKey: 'W' } })).id;
        await setTypeField(owner, strictTypeId, { field: 'startDate', requirement: 'REQUIRED' });
        await setTypeField(owner, strictTypeId, { field: 'priority', requirement: 'HIDDEN' });

        const all = ['workspace:read', 'work_items:read', 'work_items:write', 'comments:write', 'work_items:delete'] as const;
        secret = (await createApiKey(owner, { name: 'Sync', scopes: [...all] })).secret;
        secret2 = (await createApiKey(owner, { name: 'Other sync', scopes: [...all] })).secret;
        secretB = (await createApiKey(ownerB, { name: 'Theirs', scopes: [...all] })).secret;
        const verified = await verifyApiKey(secret, `${TAG}-key`);
        if (!verified.valid) throw new Error('expected a valid key');
        keyCtx = verified.ctx;
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    describe('the table', () => {
        it('forces row-level security with the three policies, and app_user may delete (the purge)', async () => {
            const rows = await prisma.$queryRaw<{ relforcerowsecurity: boolean; policies: string[] }[]>`
                SELECT c."relforcerowsecurity",
                       ARRAY(SELECT p."policyname"::text FROM pg_policies p WHERE p."tablename" = c."relname" ORDER BY 1) AS "policies"
                FROM pg_class c WHERE c."relname" = 'ApiIdempotentRequest'`;
            expect(rows).toEqual([{ relforcerowsecurity: true, policies: ['superuser_bypass', 'tenant_isolation', 'tenant_isolation_insert'] }]);
            const grants = await prisma.$queryRaw<{ privilege_type: string }[]>`
                SELECT "privilege_type" FROM information_schema.role_table_grants
                WHERE "grantee" = 'app_user' AND "table_name" = 'ApiIdempotentRequest' ORDER BY 1`;
            expect(grants.map((g) => g.privilege_type)).toEqual(expect.arrayContaining(['DELETE', 'INSERT', 'SELECT', 'UPDATE']));
        });

        it('its CHECKs refuse a hash of another shape, a half-written answer and a window past 24 hours', async () => {
            const key = await prisma.tenantApiKey.findFirstOrThrow({ where: { tenantId: tenantA } });
            const row = (over: Record<string, unknown>) => ({
                id: crypto.randomUUID(),
                tenantId: tenantA,
                apiKeyId: key.id,
                idempotencyKeyHash: 'a'.repeat(64),
                requestHash: 'b'.repeat(64),
                expiresAt: new Date(Date.now() + HOUR),
                ...over,
            });
            await expect(prisma.apiIdempotentRequest.create({ data: row({ idempotencyKeyHash: 'not-a-hash' }) })).rejects.toThrow(/ApiIdempotentRequest_hash_shape|check constraint/);
            await expect(prisma.apiIdempotentRequest.create({ data: row({ httpStatus: 201 }) })).rejects.toThrow(/ApiIdempotentRequest_answer_whole|check constraint/);
            await expect(prisma.apiIdempotentRequest.create({ data: row({ expiresAt: new Date(Date.now() + 25 * HOUR) }) })).rejects.toThrow(/ApiIdempotentRequest_expiry_window|check constraint/);
        });

        it('two workspaces never see each other\'s rows, and a row is never written into another workspace', async () => {
            const r = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body: createBody('Isolated'), headers: { 'idempotency-key': `${TAG}-iso` } });
            expect(r.status).toBe(201);
            const seenByA = await runInTenantContext(owner, (db) => db.apiIdempotentRequest.count());
            const seenByB = await runInTenantContext(ownerB, (db) => db.apiIdempotentRequest.count());
            expect(seenByA).toBeGreaterThanOrEqual(1);
            expect(seenByB).toBe(0);
            const keyA = await prisma.tenantApiKey.findFirstOrThrow({ where: { tenantId: tenantA } });
            await expect(
                runInTenantContext(ownerB, (db) =>
                    db.apiIdempotentRequest.create({
                        data: { id: crypto.randomUUID(), tenantId: tenantA, apiKeyId: keyA.id, idempotencyKeyHash: 'c'.repeat(64), requestHash: 'd'.repeat(64), expiresAt: new Date(Date.now() + HOUR) },
                    }),
                ),
            ).rejects.toThrow();
        });
    });

    describe('Idempotency-Key', () => {
        it('the same request replays the first answer and makes one item; the value and body are stored only as hashes', async () => {
            const value = `${TAG}-replay`;
            const body = createBody('Exactly once');
            const first = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body, headers: { 'idempotency-key': value } });
            const second = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body, headers: { 'idempotency-key': value } });
            expect(first.status).toBe(201);
            expect(second.status).toBe(201);
            expect(second.body.id).toBe(first.body.id);
            expect(first.headers.get('idempotent-replayed')).toBeNull();
            expect(second.headers.get('idempotent-replayed')).toBe('true');
            expect(second.headers.get('etag')).toBe(`"${first.body.version as number}"`);
            expect(await prisma.workItem.count({ where: { tenantId: tenantA, title: 'Exactly once' } })).toBe(1);

            const rows = await prisma.$queryRaw<{ idempotencyKeyHash: string; requestHash: string; responseBodyEncrypted: string; httpStatus: number }[]>`
                SELECT "idempotencyKeyHash", "requestHash", "responseBodyEncrypted", "httpStatus" FROM "ApiIdempotentRequest"
                WHERE "tenantId" = ${tenantA} AND "completedAt" IS NOT NULL`;
            const text = JSON.stringify(rows);
            expect(text).not.toContain(value);
            expect(text).not.toContain('Exactly once');
            for (const r of rows) {
                expect(r.idempotencyKeyHash).toMatch(/^[0-9a-f]{64}$/);
                expect(r.requestHash).toMatch(/^[0-9a-f]{64}$/);
                expect(r.responseBodyEncrypted).toMatch(/^v[12]:/);
            }
            // Decision 681: the bookkeeping is not audited; the create it guarded is.
            expect(await prisma.auditLog.count({ where: { tenantId: tenantA, entity: 'ApiIdempotentRequest' } })).toBe(0);
            expect(await prisma.auditLog.count({ where: { tenantId: tenantA, entityId: first.body.id as string, action: 'WORK_ITEM_CREATED' } })).toBe(1);
        });

        it('the same value with a different body is 422, and nothing is made', async () => {
            const value = `${TAG}-reuse`;
            expect((await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body: createBody('Reuse one'), headers: { 'idempotency-key': value } })).status).toBe(201);
            const again = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body: createBody('Reuse two'), headers: { 'idempotency-key': value } });
            expect(again.status).toBe(422);
            expect(code(again)).toBe('IDEMPOTENCY_KEY_REUSED');
            expect(await prisma.workItem.count({ where: { tenantId: tenantA, title: 'Reuse two' } })).toBe(0);
        });

        it('a value whose first request is still running is 409', async () => {
            const value = `${TAG}-inflight`;
            const raw = JSON.stringify(createBody('In flight'));
            const started = await beginIdempotentRequest(keyCtx, { idempotencyKey: value, requestHash: hashIdempotentRequest('POST', '/api/v1/work-items', raw) });
            expect(started.kind).toBe('proceed');
            const meanwhile = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { raw, headers: { 'idempotency-key': value } });
            expect(meanwhile.status).toBe(409);
            expect(code(meanwhile)).toBe('IDEMPOTENCY_KEY_IN_USE');
            expect(await prisma.workItem.count({ where: { tenantId: tenantA, title: 'In flight' } })).toBe(0);
        });

        it('an error releases the value, so the fixed request may be sent with it', async () => {
            const value = `${TAG}-release`;
            const bad = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body: createBody('Not yet', { typeId: 'no-such-type' }), headers: { 'idempotency-key': value } });
            expect(bad.status).toBeGreaterThanOrEqual(400);
            expect(bad.status).toBeLessThan(500);
            const good = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body: createBody('Fixed'), headers: { 'idempotency-key': value } });
            expect(good.status).toBe(201);
            expect(good.headers.get('idempotent-replayed')).toBeNull();
        });

        it('a value past its 24 hours is new again', async () => {
            const value = `${TAG}-expired`;
            const old = new Date(Date.now() - 25 * HOUR);
            const started = await beginIdempotentRequest(keyCtx, { idempotencyKey: value, requestHash: 'e'.repeat(64) }, old);
            if (started.kind !== 'proceed') throw new Error('expected to proceed');
            await finishIdempotentRequest(keyCtx, started.id, { httpStatus: 201, body: '{"id":"old"}' }, old);
            const fresh = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body: createBody('After the window'), headers: { 'idempotency-key': value } });
            expect(fresh.status).toBe(201);
            expect(fresh.body.id).not.toBe('old');
            expect(fresh.headers.get('idempotent-replayed')).toBeNull();
        });

        it('values are per key: two keys may use one value for different requests', async () => {
            const value = `${TAG}-perkey`;
            const one = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body: createBody('Per key one'), headers: { 'idempotency-key': value } });
            const two = await send(postWorkItem, 'POST', '/api/v1/work-items', secret2, { body: createBody('Per key two'), headers: { 'idempotency-key': value } });
            expect([one.status, two.status]).toEqual([201, 201]);
            expect(one.body.id).not.toBe(two.body.id);
        });

        it('a value that is not 1 to 255 visible characters is 400, and the header means nothing to a PATCH', async () => {
            const bad = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body: createBody('Bad value'), headers: { 'idempotency-key': 'has space' } });
            expect(bad.status).toBe(400);
            expect(reasonOf(bad)).toBe('IDEMPOTENCY_KEY_INVALID');
            const item = await createWorkItem(owner, { projectId: world.projectId, typeId: world.typeId, title: 'Patched' });
            const before = await prisma.apiIdempotentRequest.count({ where: { tenantId: tenantA } });
            const patched = await send(patchWorkItem, 'PATCH', `/api/v1/work-items/${item.id}`, secret, {
                params: { workItemId: item.id },
                body: { priority: 'HIGH' },
                headers: { 'idempotency-key': `${TAG}-patch` },
            });
            expect(patched.status).toBe(200);
            expect(await prisma.apiIdempotentRequest.count({ where: { tenantId: tenantA } })).toBe(before);
        });

        it('the hourly purge deletes the rows past their expiry and keeps the rest', async () => {
            const old = new Date(Date.now() - 30 * HOUR);
            const started = await beginIdempotentRequest(keyCtx, { idempotencyKey: `${TAG}-purge`, requestHash: 'f'.repeat(64) }, old);
            if (started.kind !== 'proceed') throw new Error('expected to proceed');
            const live = await prisma.apiIdempotentRequest.count({ where: { tenantId: tenantA, expiresAt: { gt: new Date() } } });
            const result = await processApiIdempotencyPurge({ tenantId: tenantA });
            expect(result.purged).toBeGreaterThanOrEqual(1);
            expect(result.failedTenants).toBe(0);
            expect(await prisma.apiIdempotentRequest.count({ where: { tenantId: tenantA, expiresAt: { lte: new Date() } } })).toBe(0);
            expect(await prisma.apiIdempotentRequest.count({ where: { tenantId: tenantA } })).toBe(live);
        });
    });

    describe('the writes', () => {
        it('a title needs If-Match (428), a stale one is 409 VERSION_CONFLICT, and the answer\'s ETag is its version', async () => {
            const item = await createWorkItem(owner, { projectId: world.projectId, typeId: world.typeId, title: 'Versioned' });
            const path = `/api/v1/work-items/${item.id}`;
            expect((await send(patchWorkItem, 'PATCH', path, secret, { params: { workItemId: item.id }, body: { title: 'No match' } })).status).toBe(428);
            const ok = await send(patchWorkItem, 'PATCH', path, secret, { params: { workItemId: item.id }, body: { title: 'Matched' }, headers: { 'if-match': `"${item.version}"` } });
            expect(ok.status).toBe(200);
            expect(ok.headers.get('etag')).toBe(`"${ok.body.version as number}"`);
            const stale = await send(patchWorkItem, 'PATCH', path, secret, { params: { workItemId: item.id }, body: { title: 'Stale' }, headers: { 'if-match': `"${item.version}"` } });
            expect(stale.status).toBe(409);
            expect(why(stale)).toBe('VERSION_CONFLICT');
        });

        it('a field set is held: FIELD_SET_UNMET and FIELD_HIDDEN on a create and a change', async () => {
            const unmet = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body: createBody('No start', { typeId: strictTypeId }) });
            expect(unmet.status).toBe(400);
            expect(why(unmet)).toBe('FIELD_SET_UNMET');
            const hidden = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body: createBody('With priority', { typeId: strictTypeId, startDate: '2049-02-01', priority: 'HIGH' }) });
            expect(hidden.status).toBe(400);
            expect(why(hidden)).toBe('FIELD_HIDDEN');
            const made = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body: createBody('Strictly made', { typeId: strictTypeId, startDate: '2049-02-01' }) });
            expect(made.status).toBe(201);
            const id = made.body.id as string;
            const change = await send(patchWorkItem, 'PATCH', `/api/v1/work-items/${id}`, secret, { params: { workItemId: id }, body: { priority: 'LOW' } });
            expect(change.status).toBe(400);
            expect(why(change)).toBe('FIELD_HIDDEN');
        });

        it('a person-only act is refused for a key, and v1 names no estimate', async () => {
            const item = await createWorkItem(owner, { projectId: world.projectId, typeId: world.typeId, title: 'Asked' });
            const comment = await addComment(owner, item.id, { body: 'An answer.' });
            expect(await failure(markWorkItemAnswer(keyCtx, item.id, { commentId: comment.id }))).toMatchObject({ status: 403, reason: 'NOT_A_PERSON' });
            const estimate = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body: createBody('Estimated', { estimatePoints: 3 }) });
            expect(estimate.status).toBe(400);
        });

        it('the audit entry says the write came through the key, and the chain holds', async () => {
            const made = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { body: createBody('Audited') });
            const entry = await prisma.auditLog.findFirstOrThrow({ where: { tenantId: tenantA, entityId: made.body.id as string, action: 'WORK_ITEM_CREATED' } });
            expect(entry.actorType).toBe('API_KEY');
            expect(entry.userId).toBe(owner.userId);
            expect(entry.detailsJson).toMatchObject({ via: 'api_key', apiKeyId: keyCtx.apiKeyId });
            expect((await verifyAuditChain(tenantA)).valid).toBe(true);
        });

        it('a key\'s comment mentions its people, who then watch the item', async () => {
            const item = await createWorkItem(owner, { projectId: world.projectId, typeId: world.typeId, title: 'Mentioned' });
            const r = await send(postComment, 'POST', `/api/v1/work-items/${item.id}/comments`, secret, {
                params: { workItemId: item.id },
                body: { body: `<@${member.userId}> please look.` },
            });
            expect(r.status).toBe(201);
            const mention = await prisma.mention.findFirst({ where: { tenantId: tenantA, workItemId: item.id, mentionedUserId: member.userId } });
            expect(mention).not.toBeNull();
            const watcher = await prisma.workItemWatcher.findFirst({ where: { tenantId: tenantA, workItemId: item.id, userId: member.userId } });
            expect(watcher).not.toBeNull();
        });

        it('a status is changed alone: with another field it is 400, alone it moves the item', async () => {
            const item = await createWorkItem(owner, { projectId: world.projectId, typeId: world.typeId, title: 'Moving' });
            const started = Object.values(world.states).find((s) => s.category === 'STARTED')!.id;
            const path = `/api/v1/work-items/${item.id}`;
            const both = await send(patchWorkItem, 'PATCH', path, secret, { params: { workItemId: item.id }, body: { statusId: started, priority: 'HIGH' } });
            expect(both.status).toBe(400);
            expect(why(both)).toBe('STATUS_CHANGED_ALONE');
            const alone = await send(patchWorkItem, 'PATCH', path, secret, { params: { workItemId: item.id }, body: { statusId: started } });
            expect(alone.status).toBe(200);
            expect(alone.body.statusId).toBe(started);
        });

        it('labels are replaced as a whole, audited once', async () => {
            const [l1, l2] = [await createLabel(owner, { name: `One ${TAG}` }), await createLabel(owner, { name: `Two ${TAG}` })];
            const item = await createWorkItem(owner, { projectId: world.projectId, typeId: world.typeId, title: 'Labelled' });
            const path = `/api/v1/work-items/${item.id}/labels`;
            expect((await send(putLabels, 'PUT', path, secret, { params: { workItemId: item.id }, body: { labelIds: [l1.id, l2.id] } })).status).toBe(200);
            const after = await send(putLabels, 'PUT', path, secret, { params: { workItemId: item.id }, body: { labelIds: [l2.id] } });
            expect(after.status).toBe(200);
            expect(after.body.labelIds).toEqual([l2.id]);
            const entries = await prisma.auditLog.findMany({ where: { tenantId: tenantA, entityId: item.id, action: 'WORK_ITEM_LABELS_CHANGED' } });
            expect(entries).toHaveLength(2);
            const same = await send(putLabels, 'PUT', path, secret, { params: { workItemId: item.id }, body: { labelIds: [l2.id] } });
            expect(same.body.version).toBe(after.body.version);
        });

        it('a key changes only its person\'s own comments', async () => {
            const item = await createWorkItem(owner, { projectId: world.projectId, typeId: world.typeId, title: 'Commented' });
            const theirs = await addComment(member, item.id, { body: 'Mine.' });
            const r = await send(patchComment, 'PATCH', `/api/v1/work-items/${item.id}/comments/${theirs.id}`, secret, {
                params: { workItemId: item.id, commentId: theirs.id },
                body: { body: 'Changed by a key.' },
            });
            expect(r.status).toBe(403);
        });

        it('a body above the cap is 413, and another workspace\'s key never reaches this one', async () => {
            const big = await send(postWorkItem, 'POST', '/api/v1/work-items', secret, { raw: JSON.stringify(createBody('x'.repeat(10), { description: 'y'.repeat(1_000_001) })) });
            expect(big.status).toBe(413);
            const theirs = await send(postWorkItem, 'POST', '/api/v1/work-items', secretB, { body: createBody('Not theirs') });
            expect(theirs.status).toBe(404);
            expect(await prisma.workItem.count({ where: { title: 'Not theirs' } })).toBe(0);
            expect(tenantB).not.toBe(tenantA);
        });
    });
});
