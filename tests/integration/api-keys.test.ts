/**
 * API keys and the v1 read API (sub-phase 5.2a; docs/porting/maps/5.2.md,
 * "API keys" and "The public API"; ADR 0020; owner decisions 641 to 651),
 * against a real Postgres, through the real route handlers:
 *
 *   - the catalogue: FORCE row-level security on both tables, no DELETE for
 *     `app_user`, the expiry CHECK refusing more than 366 days;
 *   - the secret: answered once, stored as its SHA-256, never in a list, a log
 *     row or an audit row (only ids and the display prefix);
 *   - a key acts for its member (645): two-tenant, the key reads its own
 *     workspace only; scopes (647) and projects (648) narrow it; a person-only
 *     act refuses it (`actsAsPerson`); a deactivated member's key is refused,
 *     a removed member's revoked in the removal's transaction; an expired key
 *     refused; a key never makes another key;
 *   - "Replace key": the new key works at once, the old one for 24 hours;
 *   - the per-key limit answers 429 (650);
 *   - two-tenant isolation (ISOLATION_TESTED: TenantApiKey, TenantApiKeyProject).
 */
import crypto from 'node:crypto';

import type { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';

import type { RequestContext } from '@/app-layer/types';
import { processApiKeyExpiry } from '@/app-layer/jobs/api-key-expiry';
import { createApiKey, listApiKeys, replaceApiKey, revokeApiKey } from '@/app-layer/usecases/api-keys';
import { createCustomRole } from '@/app-layer/usecases/custom-roles';
import { startTimer } from '@/app-layer/usecases/time-entry';
import { deactivateTenantMember, removeTenantMember } from '@/app-layer/usecases/tenant-admin';
import { createWorkItem } from '@/app-layer/usecases/work-item';
import { GET as getMembers } from '@/app/api/v1/members/route';
import { GET as getProjects } from '@/app/api/v1/projects/route';
import { GET as getProject } from '@/app/api/v1/projects/[projectId]/route';
import { GET as getWorkItem } from '@/app/api/v1/work-items/[workItemId]/route';
import { GET as getWorkItems } from '@/app/api/v1/work-items/route';
import { GET as getWorkspace } from '@/app/api/v1/workspace/route';
import { verifyAuditChain } from '@/lib/audit';
import { verifyApiKey } from '@/lib/auth/api-key-auth';
import { getPermissionsForRole } from '@/lib/permissions';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { clearAllRateLimits } from '@/lib/security/rate-limit';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { seedWorkWorld, type WorkWorld } from '../helpers/work-fixture';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `apk${Date.now().toString(36)}`;
const DAY = 24 * 60 * 60 * 1000;

async function failure(p: Promise<unknown>): Promise<{ status?: number; code?: string; reason?: string }> {
    try {
        await p;
    } catch (err) {
        const e = err as { status?: number; code?: string; details?: Record<string, unknown> };
        return { status: e.status, code: e.code, reason: e.details?.reason as string | undefined };
    }
    return {};
}

type Handler<P> = (req: NextRequest, ctx: { params: Promise<P> }) => Promise<Response>;

async function call<P extends Record<string, string>>(handler: Handler<P>, path: string, secret: string | null, params?: P): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers: Record<string, string> = {};
    if (secret !== null) headers.authorization = `Bearer ${secret}`;
    const res = await handler(new NextRequest(`http://localhost${path}`, { headers }), { params: Promise.resolve((params ?? {}) as P) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const ids = (body: Record<string, unknown>) => (body.items as { id: string }[]).map((i) => i.id).sort();

describeFn('API keys and the v1 read API (5.2a)', () => {
    let prisma: PrismaClient;
    let tenantA = '';
    let tenantB = '';
    let owner: RequestContext;
    let member: RequestContext;
    let viewer: RequestContext;
    let ownerB: RequestContext;
    let memberMembershipId = '';
    let worldA: WorkWorld;
    let worldA2: WorkWorld;
    let worldB: WorkWorld;
    let itemA1 = '';
    let itemA2 = '';
    let itemB = '';

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantA = (await createTenantWithDek({ name: `${TAG}a`, slug: `${TAG}a` })).id;
        tenantB = (await createTenantWithDek({ name: `${TAG}b`, slug: `${TAG}b` })).id;
        const mk = async (tenantId: string, slug: string, who: string, role: 'OWNER' | 'MEMBER' | 'VIEWER') => {
            const u = await prisma.user.create({ data: { email: `${who}-${TAG}@example.test`, name: who } });
            const m = await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            return { ctx: makeRequestContext(role, { tenantId, tenantSlug: slug, userId: u.id, requestId: `${TAG}-${who}` }), membershipId: m.id };
        };
        owner = (await mk(tenantA, `${TAG}a`, 'owner', 'OWNER')).ctx;
        const m = await mk(tenantA, `${TAG}a`, 'member', 'MEMBER');
        member = m.ctx;
        memberMembershipId = m.membershipId;
        viewer = (await mk(tenantA, `${TAG}a`, 'viewer', 'VIEWER')).ctx;
        ownerB = (await mk(tenantB, `${TAG}b`, 'ownerb', 'OWNER')).ctx;
        worldA = await seedWorkWorld(prisma, tenantA, { keyPrefix: 'APA' });
        worldA2 = await seedWorkWorld(prisma, tenantA, { keyPrefix: 'APC', teamName: 'Second team' });
        worldB = await seedWorkWorld(prisma, tenantB, { keyPrefix: 'APB' });
        itemA1 = (await createWorkItem(owner, { projectId: worldA.projectId, typeId: worldA.typeId, title: 'In the first project' })).id;
        itemA2 = (await createWorkItem(owner, { projectId: worldA2.projectId, typeId: worldA2.typeId, title: 'In the second project' })).id;
        itemB = (await createWorkItem(ownerB, { projectId: worldB.projectId, typeId: worldB.typeId, title: 'In the other workspace' })).id;
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    describe('the catalogue', () => {
        it('both tables force row-level security with the four policies, and app_user holds no DELETE', async () => {
            const rows = await prisma.$queryRaw<{ relname: string; relforcerowsecurity: boolean; policies: string[] }[]>`
                SELECT c."relname", c."relforcerowsecurity",
                       ARRAY(SELECT p."policyname"::text FROM pg_policies p WHERE p."tablename" = c."relname" ORDER BY 1) AS "policies"
                FROM pg_class c WHERE c."relname" IN ('TenantApiKey', 'TenantApiKeyProject') ORDER BY c."relname"`;
            expect(rows).toEqual([
                { relname: 'TenantApiKey', relforcerowsecurity: true, policies: ['superuser_bypass', 'tenant_isolation', 'tenant_isolation_insert'] },
                { relname: 'TenantApiKeyProject', relforcerowsecurity: true, policies: ['superuser_bypass', 'tenant_isolation', 'tenant_isolation_insert'] },
            ]);
            const grants = await prisma.$queryRaw<{ table_name: string; privilege_type: string }[]>`
                SELECT "table_name", "privilege_type" FROM information_schema.role_table_grants
                WHERE "grantee" = 'app_user' AND "table_name" IN ('TenantApiKey', 'TenantApiKeyProject') AND "privilege_type" = 'DELETE'`;
            expect(grants).toEqual([]);
        });

        it('refuses an expiry more than 366 days after the key was made', async () => {
            const key = await createApiKey(owner, { name: 'Bounded', scopes: ['workspace:read'] });
            await expect(
                prisma.$executeRaw`UPDATE "TenantApiKey" SET "expiresAt" = "createdAt" + interval '400 days', "updatedAt" = "createdAt" WHERE "id" = ${key.key.id}`,
            ).rejects.toThrow(/TenantApiKey_expiry_window|check constraint/);
            await revokeApiKey(owner, key.key.id);
        });
    });

    describe('the secret', () => {
        it('is answered once, stored only as its SHA-256, and in no list or audit row', async () => {
            const made = await createApiKey(member, { name: 'Sync job', scopes: ['work_items:read'] });
            expect(made.secret).toMatch(/^islk_[A-Za-z0-9_-]{43}$/);
            expect(made.key.keyPrefix).toBe(made.secret.slice(0, 12));
            const row = await prisma.tenantApiKey.findUniqueOrThrow({ where: { id: made.key.id } });
            expect(row.keyHash).toBe(crypto.createHash('sha256').update(made.secret).digest('hex'));
            expect(JSON.stringify(row)).not.toContain(made.secret);

            const listed = await listApiKeys(member);
            expect(JSON.stringify(listed)).not.toContain(made.secret);
            expect(JSON.stringify(listed)).not.toContain(row.keyHash);

            const audit = await prisma.auditLog.findMany({ where: { tenantId: tenantA, entityId: made.key.id } });
            expect(audit.map((a) => a.action)).toContain('API_KEY_CREATED');
            const text = JSON.stringify(audit);
            expect(text).not.toContain(made.secret);
            expect(text).not.toContain(row.keyHash);
            expect(text).toContain(made.key.keyPrefix);
            expect((await verifyAuditChain(tenantA)).valid).toBe(true);
        });
    });

    describe('who makes a key', () => {
        it('a Viewer holds no api_keys key, and a person cannot name a scope they lack', async () => {
            expect(await failure(createApiKey(viewer, { name: 'No', scopes: ['workspace:read'] }))).toMatchObject({ status: 403, reason: 'NOT_A_PERSON' });
            expect(await failure(createApiKey(member, { name: 'Deleter', scopes: ['work_items:delete'] }))).toMatchObject({ status: 400, reason: 'SCOPE_NOT_HELD' });
        });

        it('a key never makes, lists or revokes a key', async () => {
            const made = await createApiKey(owner, { name: 'Self', scopes: ['workspace:read'] });
            const verified = await verifyApiKey(made.secret, `${TAG}-self`);
            if (!verified.valid) throw new Error('expected a valid key');
            expect(await failure(createApiKey(verified.ctx, { name: 'Child', scopes: ['workspace:read'] }))).toMatchObject({ status: 403 });
            expect(await failure(listApiKeys(verified.ctx))).toMatchObject({ status: 403 });
            expect(await failure(revokeApiKey(verified.ctx, made.key.id))).toMatchObject({ status: 403 });
            await revokeApiKey(owner, made.key.id);
        });

        it('only api_keys.manage lists or revokes another person\'s key, refused and audited otherwise', async () => {
            const theirs = await createApiKey(owner, { name: 'Owner key', scopes: ['workspace:read'] });
            expect(await failure(listApiKeys(member, { all: true }))).toMatchObject({ status: 403, reason: 'API_KEYS_MANAGE_REQUIRED' });
            expect(await failure(revokeApiKey(member, theirs.key.id))).toMatchObject({ status: 403, reason: 'API_KEYS_MANAGE_REQUIRED' });
            const denied = await prisma.auditLog.findMany({ where: { tenantId: tenantA, userId: member.userId, action: 'AUTHZ_DENIED' } });
            expect(denied.length).toBeGreaterThanOrEqual(2);
            const mine = await createApiKey(member, { name: 'Member key', scopes: ['workspace:read'] });
            expect((await listApiKeys(owner, { all: true })).keys.map((k) => k.id)).toEqual(expect.arrayContaining([theirs.key.id, mine.key.id]));
            expect(await revokeApiKey(owner, mine.key.id)).toEqual({ revoked: true });
            const revoked = await prisma.tenantApiKey.findUniqueOrThrow({ where: { id: mine.key.id } });
            expect(revoked.revokedReason).toBe('BY_ADMIN');
            const bell = await prisma.notification.findFirst({ where: { tenantId: tenantA, userId: member.userId, type: 'API_KEY_REVOKED' } });
            expect(bell).not.toBeNull();
            await revokeApiKey(owner, theirs.key.id);
        });
    });

    describe('a key acts for its member', () => {
        it('reads its own workspace and nothing of another (two-tenant)', async () => {
            const a = await createApiKey(owner, { name: 'A', scopes: ['workspace:read', 'work_items:read'] });
            const b = await createApiKey(ownerB, { name: 'B', scopes: ['workspace:read', 'work_items:read'] });
            const ws = await call(getWorkspace, '/api/v1/workspace', a.secret);
            expect(ws.status).toBe(200);
            expect(ws.body).toMatchObject({ slug: `${TAG}a`, key: { id: a.key.id, scopes: ['workspace:read', 'work_items:read'] } });

            expect(ids((await call(getWorkItems, '/api/v1/work-items', a.secret)).body)).toEqual([itemA1, itemA2].sort());
            expect(ids((await call(getWorkItems, '/api/v1/work-items', b.secret)).body)).toEqual([itemB]);
            // Another workspace's item and project are 404s, never their contents.
            expect((await call(getWorkItem, `/api/v1/work-items/${itemB}`, a.secret, { workItemId: itemB })).status).toBe(404);
            expect((await call(getProject, `/api/v1/projects/${worldB.projectId}`, a.secret, { projectId: worldB.projectId })).status).toBe(404);
            // The rows themselves, read as each workspace under row-level security.
            const seenByA = await runInTenantContext(owner, (db) => db.tenantApiKey.findMany({ select: { id: true } }));
            expect(seenByA.map((k) => k.id)).toContain(a.key.id);
            expect(seenByA.map((k) => k.id)).not.toContain(b.key.id);
            const seenByB = await runInTenantContext(ownerB, (db) => db.tenantApiKey.findMany({ select: { id: true } }));
            expect(seenByB.map((k) => k.id)).toEqual([b.key.id]);
            await revokeApiKey(owner, a.key.id);
            await revokeApiKey(ownerB, b.key.id);
        });

        it('answers an item by its key, with the public names and no internal ones', async () => {
            const a = await createApiKey(owner, { name: 'Reader', scopes: ['work_items:read'] });
            const res = await call(getWorkItem, '/api/v1/work-items/APA-1', a.secret, { workItemId: 'APA-1' });
            expect(res.status).toBe(200);
            const text = JSON.stringify(res.body);
            expect(res.body).toMatchObject({ id: itemA1, key: 'APA-1' });
            for (const banned of ['tenantId', 'stateId', 'workspaceId', 'keyHash']) expect(text).not.toContain(`"${banned}"`);
            await revokeApiKey(owner, a.key.id);
        });

        it('is refused without a key, with a malformed one, and on a route its scopes do not reach (audited)', async () => {
            expect((await call(getWorkItems, '/api/v1/work-items', null)).status).toBe(401);
            expect((await call(getWorkItems, '/api/v1/work-items', 'islk_not-a-real-key')).status).toBe(401);
            const wsOnly = await createApiKey(member, { name: 'Config only', scopes: ['workspace:read'] });
            const res = await call(getWorkItems, '/api/v1/work-items', wsOnly.secret);
            expect(res.status).toBe(403);
            const denied = await prisma.auditLog.findFirst({ where: { tenantId: tenantA, action: 'AUTHZ_DENIED', entityId: wsOnly.key.id } });
            expect(denied?.detailsJson).toMatchObject({ reason: 'SCOPE_REQUIRED', scope: 'work_items:read', apiKeyId: wsOnly.key.id });
            expect((await call(getProjects, '/api/v1/projects', wsOnly.secret)).status).toBe(200);
            await revokeApiKey(member, wsOnly.key.id);
        });

        it('its projects narrow what it reads, and a key whose projects are gone sees none', async () => {
            const limited = await createApiKey(member, { name: 'One project', scopes: ['workspace:read', 'work_items:read'], projectIds: [worldA.projectId] });
            expect(ids((await call(getWorkItems, '/api/v1/work-items', limited.secret)).body)).toEqual([itemA1]);
            expect(ids((await call(getProjects, '/api/v1/projects', limited.secret)).body)).toEqual([worldA.projectId]);
            expect((await call(getWorkItem, `/api/v1/work-items/${itemA2}`, limited.secret, { workItemId: itemA2 })).status).toBe(404);
            // The project leaves the key (a cascade): the key now sees nothing, never everything.
            await prisma.tenantApiKeyProject.deleteMany({ where: { apiKeyId: limited.key.id } });
            expect(ids((await call(getWorkItems, '/api/v1/work-items', limited.secret)).body)).toEqual([]);
            expect(ids((await call(getProjects, '/api/v1/projects', limited.secret)).body)).toEqual([]);
            await revokeApiKey(member, limited.key.id);
        });

        it('never holds more than its person: a Member key reads, and is refused a person-only act', async () => {
            const k = await createApiKey(member, { name: 'Member', scopes: ['work_items:read', 'workspace:read'] });
            const verified = await verifyApiKey(k.secret, `${TAG}-person`);
            if (!verified.valid) throw new Error('expected a valid key');
            expect(verified.ctx).toMatchObject({ actorType: 'API_KEY', apiKeyId: k.key.id, userId: member.userId });
            expect(verified.ctx.appPermissions.work_items.edit).toBe(false);
            expect(verified.ctx.appPermissions.admin.manage).toBe(false);
            expect(await failure(startTimer(verified.ctx, { workItemId: itemA1, timeZone: 'UTC' }))).toMatchObject({ status: 403 });
            expect((await call(getMembers, '/api/v1/members', k.secret)).status).toBe(200);
            await revokeApiKey(member, k.key.id);
        });

        it('is refused while its member is deactivated, and revoked when the member is removed', async () => {
            const k = await createApiKey(member, { name: 'Leaver', scopes: ['work_items:read'] });
            expect((await call(getWorkItems, '/api/v1/work-items', k.secret)).status).toBe(200);
            await deactivateTenantMember(owner, { membershipId: memberMembershipId });
            expect((await call(getWorkItems, '/api/v1/work-items', k.secret)).status).toBe(401);
            await prisma.tenantMembership.update({ where: { id: memberMembershipId }, data: { status: 'ACTIVE', deactivatedAt: null } });
            expect((await call(getWorkItems, '/api/v1/work-items', k.secret)).status).toBe(200);

            await removeTenantMember(owner, { membershipId: memberMembershipId });
            const row = await prisma.tenantApiKey.findUniqueOrThrow({ where: { id: k.key.id } });
            expect(row.revokedAt).not.toBeNull();
            expect(row.revokedReason).toBe('MEMBER_REMOVED');
            expect((await call(getWorkItems, '/api/v1/work-items', k.secret)).status).toBe(401);
            const audit = await prisma.auditLog.findFirst({ where: { tenantId: tenantA, action: 'API_KEYS_REVOKED_MEMBER_REMOVED' } });
            expect(audit?.entityId).toBe(member.userId);
        });

        it('is refused once expired', async () => {
            const k = await createApiKey(owner, { name: 'Short', scopes: ['workspace:read'] });
            await prisma.$executeRaw`UPDATE "TenantApiKey" SET "createdAt" = now() - interval '2 days', "updatedAt" = now() - interval '2 days', "expiresAt" = now() - interval '1 day' WHERE "id" = ${k.key.id}`;
            expect((await call(getWorkspace, '/api/v1/workspace', k.secret)).status).toBe(401);
            expect((await listApiKeys(owner)).keys.find((x) => x.id === k.key.id)).toMatchObject({ expired: true, viewer: { replace: false } });
        });
    });

    describe('custom roles', () => {
        it('a save holding api_keys.manage without api_keys.create is refused', async () => {
            const grants = getPermissionsForRole('ADMIN');
            grants.api_keys = { create: false, manage: true };
            expect(await failure(createCustomRole(owner, { name: `Manage only ${TAG}`, baseRole: 'ADMIN', grantsJson: grants }))).toMatchObject({ status: 400, reason: 'API_KEYS_MANAGE_NEEDS_CREATE' });
            grants.api_keys = { create: true, manage: true };
            await expect(createCustomRole(owner, { name: `Manage and create ${TAG}`, baseRole: 'ADMIN', grantsJson: grants })).resolves.toMatchObject({ name: `Manage and create ${TAG}` });
        });
    });

    describe('the expiry reminder (api-key-expiry)', () => {
        it('reminds the person of a key expiring within seven days, once, and of no other key', async () => {
            const soon = await createApiKey(owner, { name: 'Soon', scopes: ['workspace:read'] });
            const later = await createApiKey(owner, { name: 'Later', scopes: ['workspace:read'] });
            const never = await createApiKey(owner, { name: 'Never', scopes: ['workspace:read'] });
            const gone = await createApiKey(owner, { name: 'Gone', scopes: ['workspace:read'] });
            await prisma.$executeRaw`UPDATE "TenantApiKey" SET "expiresAt" = now() + interval '3 days' WHERE "id" IN (${soon.key.id}, ${gone.key.id})`;
            await prisma.$executeRaw`UPDATE "TenantApiKey" SET "expiresAt" = now() + interval '30 days' WHERE "id" = ${later.key.id}`;
            await revokeApiKey(owner, gone.key.id);
            await prisma.notification.deleteMany({ where: { tenantId: tenantA, type: 'API_KEY_EXPIRING' } });

            const first = await processApiKeyExpiry({ tenantId: tenantA });
            expect(first).toMatchObject({ keys: 1, reminded: 1, failedTenants: 0 });
            const bells = await prisma.notification.findMany({ where: { tenantId: tenantA, type: 'API_KEY_EXPIRING' } });
            expect(bells.map((b) => b.userId)).toEqual([owner.userId]);
            expect(JSON.stringify(bells)).toContain(soon.key.keyPrefix);
            for (const k of [later, never, gone]) expect(JSON.stringify(bells)).not.toContain(k.key.keyPrefix);
            // A second run the same day writes nothing more.
            expect(await processApiKeyExpiry({ tenantId: tenantA })).toMatchObject({ reminded: 0 });
            for (const k of [soon, later, never]) await revokeApiKey(owner, k.key.id);
        });
    });

    describe('"Replace key"', () => {
        it('gives a new secret with the same name and scopes; the old one works for 24 hours, then a second replace ends it', async () => {
            const first = await createApiKey(owner, { name: 'Rolling', scopes: ['workspace:read'], expiresOn: null });
            const before = Date.now();
            const second = await replaceApiKey(owner, first.key.id, {});
            expect(second.secret).not.toBe(first.secret);
            expect(second.key).toMatchObject({ name: 'Rolling', scopes: ['workspace:read'], replacesKeyId: first.key.id });
            const old = await prisma.tenantApiKey.findUniqueOrThrow({ where: { id: first.key.id } });
            expect(old.revokedAt).toBeNull();
            expect(old.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + DAY - 1000);
            expect(old.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + DAY + 1000);
            expect((await call(getWorkspace, '/api/v1/workspace', first.secret)).status).toBe(200);
            expect((await call(getWorkspace, '/api/v1/workspace', second.secret)).status).toBe(200);

            const third = await replaceApiKey(owner, second.key.id, {});
            const ended = await prisma.tenantApiKey.findUniqueOrThrow({ where: { id: first.key.id } });
            expect(ended.revokedReason).toBe('REPLACED');
            expect((await call(getWorkspace, '/api/v1/workspace', first.secret)).status).toBe(401);
            expect((await call(getWorkspace, '/api/v1/workspace', third.secret)).status).toBe(200);
            expect(JSON.stringify(await prisma.auditLog.findMany({ where: { tenantId: tenantA, action: 'API_KEY_REPLACED' } }))).not.toContain(third.secret);
            await revokeApiKey(owner, second.key.id);
            await revokeApiKey(owner, third.key.id);
        });

        it('replaces only one\'s own live key', async () => {
            const theirs = await createApiKey(ownerB, { name: 'Other workspace', scopes: ['workspace:read'] });
            expect(await failure(replaceApiKey(owner, theirs.key.id, {}))).toMatchObject({ status: 404 });
            await revokeApiKey(ownerB, theirs.key.id);
            expect(await failure(replaceApiKey(ownerB, theirs.key.id, {}))).toMatchObject({ status: 409, code: 'API_KEY_NOT_LIVE' });
        });
    });

    describe('the limits (decision 650)', () => {
        const previous = process.env.RATE_LIMIT_ENABLED;
        beforeEach(() => {
            process.env.RATE_LIMIT_ENABLED = '1';
            clearAllRateLimits();
        });
        afterEach(() => {
            if (previous === undefined) delete process.env.RATE_LIMIT_ENABLED;
            else process.env.RATE_LIMIT_ENABLED = previous;
            clearAllRateLimits();
        });

        it('a key\'s 121st read in a minute is a 429 with Retry-After, and another key is unaffected', async () => {
            const busy = await createApiKey(owner, { name: 'Busy', scopes: ['workspace:read'] });
            const calm = await createApiKey(owner, { name: 'Calm', scopes: ['workspace:read'] });
            for (let i = 0; i < 120; i += 1) {
                expect((await call(getWorkspace, '/api/v1/workspace', busy.secret)).status).toBe(200);
            }
            const res = await getWorkspace(new NextRequest('http://localhost/api/v1/workspace', { headers: { authorization: `Bearer ${busy.secret}` } }), { params: Promise.resolve({}) });
            expect(res.status).toBe(429);
            expect(res.headers.get('retry-after')).not.toBeNull();
            expect((await call(getWorkspace, '/api/v1/workspace', calm.secret)).status).toBe(200);
            await revokeApiKey(owner, busy.key.id);
            await revokeApiKey(owner, calm.key.id);
        });
    });
});
