/**
 * The v1 write matrix (sub-phase 5.2b; owner decisions 642, 643 and 645; the
 * map's rules 4 and 8): every `V1_ROUTES` row that is not a GET, through its
 * real handler, against a real Postgres. For each row:
 *
 *   - a key holding the row's scope alone is answered the row's status (201
 *     for a create, else 200), with the response component's schema parsing
 *     the body (the OpenAPI document is that schema);
 *   - a key holding every other scope, and a read-only key, are a 403;
 *   - the key of a person now a Viewer is a 403 (its person may not write);
 *   - another workspace's ids are a 404;
 *   - a key limited to another project of the workspace is a 404.
 *
 * Each case prepares its own rows through the usecases (a delete removes
 * what it is given), so the cases do not touch each other's. The population
 * is `V1_ROUTES` itself, and every write row must have a preparation here:
 * a new write row fails this suite until it has one.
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
import { createWorkItem, deleteWorkItem } from '@/app-layer/usecases/work-item';
import { addComment, addWorkItemLink } from '@/app-layer/usecases/work-item-collab';
import { addWorkItemRelation } from '@/app-layer/usecases/work-item-relations';
import { API_KEY_SCOPES, type ApiKeyScope } from '@/lib/api-keys/scopes';
import { V1_ROUTES, routeFileOf, type V1Route } from '@/lib/api/v1/routes';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { REPO_ROOT } from '../../helpers/git-files';
import { prismaTestClient, resetDatabase } from '../../helpers/db';
import { makeRequestContext } from '../../helpers/make-context';
import { seedWorkWorld, type WorkWorld } from '../../helpers/work-fixture';
import { DB_AVAILABLE } from '../db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `v1w${Date.now().toString(36)}`;

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

const WRITES = V1_ROUTES.filter((r) => r.method !== 'GET');

async function handlerOf(route: V1Route): Promise<Handler> {
    const mod = (await import(path.join(REPO_ROOT, routeFileOf(route.path)))) as Record<string, Handler>;
    return mod[route.method]!;
}

function paramNames(p: string): string[] {
    return [...p.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
}

/** One side of the matrix: a workspace's owner, its world and its configuration. */
interface Side {
    ctx: RequestContext;
    world: WorkWorld;
    cycleId: string;
    milestoneId: string;
    labelId: string;
    fieldId: string;
}

interface Prepared {
    params: Record<string, string>;
    body?: unknown;
    headers?: Record<string, string>;
}

const item = (s: Side, title = 'An item') => createWorkItem(s.ctx, { projectId: s.world.projectId, typeId: s.world.typeId, title });

/** How each write row's case is made. Keyed by operation id; every write row has one. */
const PREPARE: Record<string, (s: Side) => Promise<Prepared>> = {
    createWorkItem: async (s) => ({ params: {}, body: { projectId: s.world.projectId, typeId: s.world.typeId, title: 'Made through a key' } }),
    updateWorkItem: async (s) => {
        const it = await item(s);
        return { params: { workItemId: it.id }, body: { title: 'Renamed through a key' }, headers: { 'if-match': `"${it.version}"` } };
    },
    deleteWorkItem: async (s) => ({ params: { workItemId: (await item(s)).id } }),
    restoreWorkItem: async (s) => {
        const it = await item(s);
        await deleteWorkItem(s.ctx, it.id);
        return { params: { workItemId: it.id } };
    },
    setAssignee: async (s) => ({ params: { workItemId: (await item(s)).id }, body: { assigneeId: s.ctx.userId } }),
    setWaitingOn: async (s) => ({ params: { workItemId: (await item(s)).id }, body: { waitingOnId: s.ctx.userId } }),
    setCycle: async (s) => ({ params: { workItemId: (await item(s)).id }, body: { cycleId: s.cycleId } }),
    setMilestone: async (s) => ({ params: { workItemId: (await item(s)).id }, body: { milestoneId: s.milestoneId } }),
    setLabels: async (s) => ({ params: { workItemId: (await item(s)).id }, body: { labelIds: [s.labelId] } }),
    setCustomFieldValue: async (s) => ({ params: { workItemId: (await item(s)).id, fieldId: s.fieldId }, body: { value: 'Set through a key' } }),
    createRelation: async (s) => {
        const [one, two] = [await item(s, 'One'), await item(s, 'Two')];
        return { params: { workItemId: one.id }, body: { type: 'BLOCKS', workItemId: two.id } };
    },
    deleteRelation: async (s) => {
        const [one, two] = [await item(s, 'One'), await item(s, 'Two')];
        const rel = await addWorkItemRelation(s.ctx, one.id, { type: 'BLOCKS', toId: two.id });
        return { params: { workItemId: one.id, relationId: rel.id } };
    },
    createLink: async (s) => ({ params: { workItemId: (await item(s)).id }, body: { type: 'URL', location: 'https://example.com/spec' } }),
    deleteLink: async (s) => {
        const it = await item(s);
        const link = await addWorkItemLink(s.ctx, it.id, { type: 'URL', location: 'https://example.com/old' });
        return { params: { workItemId: it.id, linkId: link.id } };
    },
    createComment: async (s) => ({ params: { workItemId: (await item(s)).id }, body: { body: 'Commented through a key.' } }),
    updateComment: async (s) => {
        const it = await item(s);
        const c = await addComment(s.ctx, it.id, { body: 'Before.' });
        return { params: { workItemId: it.id, commentId: c.id }, body: { body: 'After, through a key.' } };
    },
    deleteComment: async (s) => {
        const it = await item(s);
        const c = await addComment(s.ctx, it.id, { body: 'Going.' });
        return { params: { workItemId: it.id, commentId: c.id } };
    },
};

describeFn('the v1 write matrix (5.2b)', () => {
    let prisma: PrismaClient;
    let a: Side;
    let b: Side;
    let otherProjectId: string;
    const secrets: Record<string, string> = {};

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        const ta = (await createTenantWithDek({ name: `${TAG}a`, slug: `${TAG}a` })).id;
        const tb = (await createTenantWithDek({ name: `${TAG}b`, slug: `${TAG}b` })).id;
        const mk = async (tenantId: string, slug: string, who: string, role: 'OWNER' | 'VIEWER') => {
            const u = await prisma.user.create({ data: { email: `${who}-${TAG}@example.test`, name: who } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            return makeRequestContext(role, { tenantId, tenantSlug: slug, userId: u.id, requestId: `${TAG}-${who}` });
        };
        const side = async (ctx: RequestContext, keyPrefix: string): Promise<Side> => {
            const world = await seedWorkWorld(prisma, ctx.tenantId, { keyPrefix });
            const cycle = await createCycle(ctx, { teamId: world.teamId, startsOn: '2049-01-04', endsOn: '2049-01-17' });
            const milestone = await createMilestone(ctx, world.projectId, { name: 'Launch' });
            const label = await createLabel(ctx, { name: `Billing ${keyPrefix}` });
            const field = await createCustomField(ctx, world.projectId, { name: 'Notes', type: 'TEXT' });
            return { ctx, world, cycleId: cycle.id, milestoneId: milestone.id, labelId: label.id, fieldId: field.id };
        };
        const owner = await mk(ta, `${TAG}a`, 'owner', 'OWNER');
        const viewer = await mk(ta, `${TAG}a`, 'viewer', 'VIEWER');
        a = await side(owner, 'VWA');
        b = await side(await mk(tb, `${TAG}b`, 'ownerb', 'OWNER'), 'VWB');
        otherProjectId = (await seedWorkWorld(prisma, ta, { keyPrefix: 'VWC' })).projectId;

        const make = async (name: string, scopes: ApiKeyScope[], projectIds?: string[]) =>
            (secrets[name] = (await createApiKey(owner, { name, scopes, ...(projectIds ? { projectIds } : {}) })).secret);
        for (const scope of API_KEY_SCOPES) {
            await make(`only:${scope}`, [scope]);
            await make(`allBut:${scope}`, API_KEY_SCOPES.filter((s) => s !== scope));
        }
        await make('read', ['workspace:read', 'work_items:read']);
        await make('all', [...API_KEY_SCOPES]);
        await make('elsewhere', [...API_KEY_SCOPES], [otherProjectId]);
        // A Viewer holds no api_keys key: this is a key its person made as a Member, before
        // being made a Viewer. Every write asks a key the Viewer does not hold (decision 645).
        secrets.viewer = (
            await createApiKey(makeRequestContext('MEMBER', { tenantId: viewer.tenantId, tenantSlug: viewer.tenantSlug, userId: viewer.userId }), {
                name: 'viewer',
                scopes: ['work_items:read', 'work_items:write', 'comments:write'],
            })
        ).secret;
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    async function call(route: V1Route, secret: string, prepared: Prepared): Promise<{ status: number; body: unknown }> {
        let p = `/api/v1${route.path}`;
        for (const name of paramNames(route.path)) p = p.replace(`{${name}}`, prepared.params[name]!);
        const headers: Record<string, string> = { authorization: `Bearer ${secret}`, ...prepared.headers };
        if (prepared.body !== undefined) headers['content-type'] = 'application/json';
        const req = new NextRequest(`http://localhost${p}`, {
            method: route.method,
            headers,
            ...(prepared.body !== undefined ? { body: JSON.stringify(prepared.body) } : {}),
        });
        const res = await (await handlerOf(route))(req, { params: Promise.resolve(prepared.params) });
        return { status: res.status, body: await res.json() };
    }

    const cases = WRITES.map((r) => [`${r.method} ${r.path}`, r] as const);

    it('finds the write population, and every row has its case', () => {
        expect(WRITES.length).toBe(17);
        expect(WRITES.map((r) => r.operationId).sort()).toEqual(Object.keys(PREPARE).sort());
    });

    it.each(cases)('%s: its scope alone answers the documented shape', async (_n, route) => {
        const res = await call(route, secrets[`only:${route.scope}`]!, await PREPARE[route.operationId]!(a));
        expect({ status: res.status, body: res.status >= 300 ? res.body : null }).toEqual({ status: route.status ?? 200, body: null });
        const parsed = route.response.safeParse(res.body);
        expect(parsed.success ? null : parsed.error.issues.slice(0, 3)).toBeNull();
    });

    it.each(cases)('%s: every other scope, and a read-only key, are a 403', async (_n, route) => {
        const prepared = await PREPARE[route.operationId]!(a);
        expect((await call(route, secrets[`allBut:${route.scope}`]!, prepared)).status).toBe(403);
        expect((await call(route, secrets.read!, prepared)).status).toBe(403);
    });

    it.each(cases)('%s: a Viewer\'s key is a 403', async (_n, route) => {
        expect((await call(route, secrets.viewer!, await PREPARE[route.operationId]!(a))).status).toBe(403);
    });

    it.each(cases)('%s: another workspace\'s ids are a 404', async (_n, route) => {
        expect((await call(route, secrets.all!, await PREPARE[route.operationId]!(b))).status).toBe(404);
    });

    it.each(cases)('%s: a key limited to another project is a 404', async (_n, route) => {
        expect((await call(route, secrets.elsewhere!, await PREPARE[route.operationId]!(a))).status).toBe(404);
    });
});
