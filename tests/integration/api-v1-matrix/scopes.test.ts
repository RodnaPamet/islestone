/**
 * The v1 scope matrix (sub-phase 5.2a; owner decisions 642, 645 and 647; the
 * map's rule 4): every `V1_ROUTES` read, through its real handler, against a
 * real Postgres:
 *
 *   - a key holding the row's scope is answered 200, with the response
 *     component's schema parsing the body (the OpenAPI document is that
 *     schema, so what the document promises is what a key receives);
 *   - a key holding only the other read scope is a 403;
 *   - the key of a person now a Viewer reads every row, as its Viewer does;
 *   - a row with a path parameter answers 404 for another workspace's id.
 *
 * The population is `V1_ROUTES`' reads (every GET row), so a new read is
 * driven here without an edit; the writes have their own matrix beside it
 * (`writes.test.ts`, 5.2b).
 */
import path from 'node:path';

import type { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';

import type { RequestContext } from '@/app-layer/types';
import { createApiKey } from '@/app-layer/usecases/api-keys';
import { createCustomField } from '@/app-layer/usecases/custom-field';
import { createCycle } from '@/app-layer/usecases/cycle';
import { createLabel } from '@/app-layer/usecases/label';
import { createMilestone } from '@/app-layer/usecases/milestone';
import { createWorkItem } from '@/app-layer/usecases/work-item';
import { addComment, addWorkItemLink } from '@/app-layer/usecases/work-item-collab';
import { addWorkItemRelation } from '@/app-layer/usecases/work-item-relations';
import { V1_ROUTES, routeFileOf, type V1Route } from '@/lib/api/v1/routes';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { REPO_ROOT } from '../../helpers/git-files';
import { prismaTestClient, resetDatabase } from '../../helpers/db';
import { makeRequestContext } from '../../helpers/make-context';
import { seedWorkWorld, type WorkWorld } from '../../helpers/work-fixture';
import { DB_AVAILABLE } from '../db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `v1m${Date.now().toString(36)}`;

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function handlerOf(route: V1Route): Promise<Handler> {
    const mod = (await import(path.join(REPO_ROOT, routeFileOf(route.path)))) as Record<string, Handler>;
    return mod[route.method]!;
}

function paramNames(p: string): string[] {
    return [...p.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
}

const READS = V1_ROUTES.filter((r) => r.method === 'GET');

describeFn('the v1 scope matrix (5.2a)', () => {
    let prisma: PrismaClient;
    let owner: RequestContext;
    let viewer: RequestContext;
    let ownerB: RequestContext;
    let world: WorkWorld;
    let worldB: WorkWorld;
    const ids: Record<string, string> = {};
    const idsB: Record<string, string> = {};
    const secrets: Record<string, string> = {};

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        const a = (await createTenantWithDek({ name: `${TAG}a`, slug: `${TAG}a` })).id;
        const b = (await createTenantWithDek({ name: `${TAG}b`, slug: `${TAG}b` })).id;
        const mk = async (tenantId: string, slug: string, who: string, role: 'OWNER' | 'VIEWER') => {
            const u = await prisma.user.create({ data: { email: `${who}-${TAG}@example.test`, name: who } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            return makeRequestContext(role, { tenantId, tenantSlug: slug, userId: u.id, requestId: `${TAG}-${who}` });
        };
        owner = await mk(a, `${TAG}a`, 'owner', 'OWNER');
        viewer = await mk(a, `${TAG}a`, 'viewer', 'VIEWER');
        ownerB = await mk(b, `${TAG}b`, 'ownerb', 'OWNER');
        world = await seedWorkWorld(prisma, a, { keyPrefix: 'VMA' });
        worldB = await seedWorkWorld(prisma, b, { keyPrefix: 'VMB' });

        await createMilestone(owner, world.projectId, { name: 'Launch' });
        await createCustomField(owner, world.projectId, { name: 'Stage', type: 'SELECT', options: [{ name: 'Alpha' }] });
        await createLabel(owner, { name: 'Billing' });
        await createCycle(owner, { teamId: world.teamId, startsOn: '2049-01-04', endsOn: '2049-01-17' });
        const one = await createWorkItem(owner, { projectId: world.projectId, typeId: world.typeId, title: 'First' });
        const two = await createWorkItem(owner, { projectId: world.projectId, typeId: world.typeId, title: 'Second', description: 'Plain text, converted by its lines.' });
        await addWorkItemRelation(owner, one.id, { type: 'BLOCKS', toId: two.id });
        await addWorkItemLink(owner, one.id, { type: 'URL', location: 'https://example.com/spec' });
        await addComment(owner, one.id, { body: 'A comment.' });
        Object.assign(ids, { projectId: world.projectId, teamId: world.teamId, workItemId: one.id });
        const itemB = await createWorkItem(ownerB, { projectId: worldB.projectId, typeId: worldB.typeId, title: 'Theirs' });
        Object.assign(idsB, { projectId: worldB.projectId, teamId: worldB.teamId, workItemId: itemB.id });

        secrets.ws = (await createApiKey(owner, { name: 'ws', scopes: ['workspace:read'] })).secret;
        secrets.wi = (await createApiKey(owner, { name: 'wi', scopes: ['work_items:read'] })).secret;
        secrets.both = (await createApiKey(owner, { name: 'both', scopes: ['workspace:read', 'work_items:read'] })).secret;
        // A Viewer holds no api_keys key: this is a key its person made as a Member, before being made a
        // Viewer. The key reads with the membership's set as it is now (decision 645).
        secrets.viewer = (await createApiKey(makeRequestContext('MEMBER', { tenantId: viewer.tenantId, tenantSlug: viewer.tenantSlug, userId: viewer.userId }), { name: 'viewer', scopes: ['workspace:read', 'work_items:read'] })).secret;
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    async function call(route: V1Route, secret: string, params: Record<string, string>): Promise<{ status: number; body: unknown }> {
        let p = `/api/v1${route.path}`;
        for (const name of paramNames(route.path)) p = p.replace(`{${name}}`, params[name]!);
        const res = await (await handlerOf(route))(new NextRequest(`http://localhost${p}`, { headers: { authorization: `Bearer ${secret}` } }), { params: Promise.resolve(params) });
        return { status: res.status, body: await res.json() };
    }

    const scoped = (route: V1Route) => (route.scope === 'workspace:read' ? 'ws' : route.scope === 'work_items:read' ? 'wi' : 'both');
    const other = (route: V1Route) => (route.scope === 'workspace:read' ? 'wi' : 'ws');

    it.each(READS.map((r) => [`${r.method} ${r.path}`, r] as const))('%s: its scope answers the documented shape', async (_n, route) => {
        const res = await call(route, secrets[scoped(route)]!, ids);
        expect(res.status).toBe(200);
        const parsed = route.response.safeParse(res.body);
        expect(parsed.success ? null : parsed.error.issues.slice(0, 3)).toBeNull();
    });

    it.each(READS.filter((r) => r.scope !== 'any').map((r) => [`${r.method} ${r.path}`, r] as const))('%s: the other scope is a 403', async (_n, route) => {
        expect((await call(route, secrets[other(route)]!, ids)).status).toBe(403);
    });

    it.each(READS.map((r) => [`${r.method} ${r.path}`, r] as const))('%s: a Viewer\'s key reads it', async (_n, route) => {
        expect((await call(route, secrets.viewer!, ids)).status).toBe(200);
    });

    it.each(READS.filter((r) => r.path.includes('{')).map((r) => [`${r.method} ${r.path}`, r] as const))('%s: another workspace\'s id is a 404', async (_n, route) => {
        expect((await call(route, secrets.both!, idsB)).status).toBe(404);
    });

    it('the lists carry what the workspace holds', async () => {
        const items = (await call(V1_ROUTES.find((r) => r.operationId === 'listWorkItems')!, secrets.both!, ids)).body as { items: { key: string }[]; pageInfo: unknown };
        expect(items.items.map((i) => i.key).sort()).toEqual(['VMA-1', 'VMA-2']);
        const rel = (await call(V1_ROUTES.find((r) => r.operationId === 'listRelations')!, secrets.both!, ids)).body as { items: unknown[] };
        expect(rel.items).toHaveLength(1);
        const byKey = await call(V1_ROUTES.find((r) => r.operationId === 'getWorkItem')!, secrets.both!, { workItemId: 'VMA-2' });
        expect(byKey.body).toMatchObject({ key: 'VMA-2', descriptionText: 'Plain text, converted by its lines.' });
    });
});
