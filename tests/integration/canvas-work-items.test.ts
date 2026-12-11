/**
 * "Create work items" from a canvas's shapes against a real Postgres
 * (sub-phase 4.2c; decision 393; `docs/canvas.md`, "Work items on the
 * canvas"): one item per shape through the create path, all or nothing,
 * each `WORK_ITEM_CREATED` naming the canvas, one counts-only
 * `WORK_ITEMS_CREATED_FROM_CANVAS`, the refusals named by row and shape, and
 * the keys past the route's (`pages.edit`, `projects.view`) audited.
 */
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@prisma/client';

import { DB_AVAILABLE } from './db-helper';

const mockAuth = jest.fn();
jest.mock('@/auth', () => ({ auth: () => mockAuth() }));
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: async () => ({ id: 'canvas-items-job' }),
    getQueue: () => ({ getJob: async () => null }),
}));

import type { RequestContext } from '@/app-layer/types';
import { createWorkItemsFromCanvas } from '@/app-layer/usecases/canvas-work-items';
import { setElectricalDesignSettings } from '@/app-layer/usecases/electrical-design-settings';
import { createPage, deletePage } from '@/app-layer/usecases/page';
import { createProject, setProjectArchived } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { createWorkItemType } from '@/app-layer/usecases/work-item-type';
import { verifyAuditChain } from '@/lib/audit';
import { CANVAS_ITEM_TITLE_MAX } from '@/lib/canvas/work-items';
import { AppError } from '@/lib/errors/types';
import { getPermissionsForRole } from '@/lib/permissions';
import { CreateCanvasWorkItemsSchema } from '@/lib/schemas/canvas';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `cwi${Date.now().toString(36)}`;

describeFn('"Create work items" from a canvas (4.2c, decision 393)', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let owner: RequestContext;
    let member: RequestContext;
    let viewer: RequestContext;
    const w: Record<string, string> = {};

    async function person(role: 'OWNER' | 'MEMBER' | 'VIEWER', name: string): Promise<RequestContext> {
        const u = await prisma.user.create({ data: { email: `${name}-${TAG}@example.test`, name } });
        await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
        return makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-${name}` });
    }

    const reasonOf = async (p: Promise<unknown>) => {
        try {
            await p;
        } catch (err) {
            if (err instanceof AppError) return { status: err.status, ...(err.details as Record<string, unknown> | undefined) };
            throw err;
        }
        throw new Error('expected a refusal');
    };
    const itemCount = () => prisma.workItem.count({ where: { tenantId } });
    const body = (items: Array<{ shapeId: string; title: string } | { line: string; title: string }>, extra: Record<string, unknown> = {}) =>
        CreateCanvasWorkItemsSchema.parse({ projectId: w.project, typeId: w.type, items, ...extra });

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        owner = await person('OWNER', 'olive');
        member = await person('MEMBER', 'max');
        viewer = await person('VIEWER', 'vic');
        const team = await createTeam(owner, { name: 'Canvas' });
        w.project = (await createProject(owner, { teamId: team.id, name: 'Canvas', keyPrefix: 'CAN' })).id;
        w.archived = (await createProject(owner, { teamId: team.id, name: 'Shelved', keyPrefix: 'SHV' })).id;
        w.type = (await createWorkItemType(owner, { name: 'Task' })).id;
        w.canvas = (await createPage(owner, { projectId: w.project, title: 'Workshop', kind: 'CANVAS' })).id;
        w.workspaceCanvas = (await createPage(owner, { projectId: null, title: 'Ideas', kind: 'CANVAS' })).id;
        w.text = (await createPage(owner, { projectId: w.project, title: 'Notes' })).id;
        w.archivedCanvas = (await createPage(owner, { projectId: w.archived, title: 'Old board', kind: 'CANVAS' })).id;
        await setProjectArchived(owner, w.archived, true);
        await setElectricalDesignSettings(owner, { enabled: true });
        w.design = (await createPage(owner, { projectId: w.project, title: 'Roof PV', kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' })).id;
    });

    afterAll(async () => {
        await resetDatabase(prisma);
    });

    it('makes one item per shape, in order, each through the create path, and answers each shape with its item', async () => {
        const out = await createWorkItemsFromCanvas(
            member,
            w.canvas!,
            body([
                { shapeId: 'shape:a', title: '  Write   the brief \n ' },
                { shapeId: 'shape:b', title: 'Book the <b>room</b>' },
                { shapeId: 'shape:c', title: 'Send the invites' },
            ], { priority: 'HIGH' }),
        );
        expect(out.items.map((i) => i.shapeId)).toEqual(['shape:a', 'shape:b', 'shape:c']);
        expect(out.items.map((i) => i.key)).toEqual(['CAN-1', 'CAN-2', 'CAN-3']);
        const rows = await prisma.workItem.findMany({ where: { id: { in: out.items.map((i) => i.workItemId) } }, orderBy: { number: 'asc' } });
        expect(rows.map((r) => [r.title, r.priority, r.projectId, r.createdByUserId])).toEqual([
            ['Write the brief', 'HIGH', w.project, member.userId],
            ['Book the room', 'HIGH', w.project, member.userId],
            ['Send the invites', 'HIGH', w.project, member.userId],
        ]);
        // The create path's own entry per item, naming the canvas; one entry for the act, counts and ids only.
        const created = await prisma.auditLog.findMany({ where: { tenantId, action: 'WORK_ITEM_CREATED', entityId: { in: out.items.map((i) => i.workItemId) } } });
        expect(created).toHaveLength(3);
        for (const e of created) expect(JSON.stringify(e.metadataJson)).toContain(w.canvas);
        const act = await prisma.auditLog.findMany({ where: { tenantId, action: 'WORK_ITEMS_CREATED_FROM_CANVAS' } });
        expect(act).toHaveLength(1);
        expect(act[0]!.entityId).toBe(w.canvas);
        expect(act[0]!.metadataJson).toMatchObject({ count: 3, pageId: w.canvas, projectId: w.project });
        expect(JSON.stringify(act[0])).not.toMatch(/brief|room|invites/);
    });

    it('takes a workspace canvas, the project named in the request', async () => {
        const out = await createWorkItemsFromCanvas(owner, w.workspaceCanvas!, body([{ shapeId: 'shape:ws', title: 'From the workspace' }]));
        expect(out.items).toHaveLength(1);
        expect((await prisma.workItem.findUniqueOrThrow({ where: { id: out.items[0]!.workItemId } })).projectId).toBe(w.project);
    });

    it('refuses a row with no title or one past 200 characters, naming the row and its shape, and writes nothing', async () => {
        const before = await itemCount();
        expect(await reasonOf(createWorkItemsFromCanvas(member, w.canvas!, body([{ shapeId: 'shape:ok', title: 'Fine' }, { shapeId: 'shape:blank', title: ' <i></i> ' }])))).toMatchObject({
            status: 400, reason: 'TITLE_EMPTY', row: 1, shapeId: 'shape:blank',
        });
        expect(await reasonOf(createWorkItemsFromCanvas(member, w.canvas!, body([{ shapeId: 'shape:long', title: 'x'.repeat(CANVAS_ITEM_TITLE_MAX + 1) }])))).toMatchObject({
            status: 400, reason: 'TITLE_TOO_LONG', row: 0,
        });
        expect(await reasonOf(createWorkItemsFromCanvas(member, w.canvas!, body([{ shapeId: 'shape:x', title: 'a' }, { shapeId: 'shape:x', title: 'b' }])))).toMatchObject({
            status: 400, reason: 'SHAPE_REPEATED', row: 1,
        });
        expect(await itemCount()).toBe(before);
    });

    it('is all or nothing: a refusal on any row leaves no item and no number used', async () => {
        const before = await itemCount();
        // The assignee is not a member: the first row is refused inside the transaction.
        const refused = await reasonOf(createWorkItemsFromCanvas(member, w.canvas!, body([{ shapeId: 'shape:p', title: 'One' }, { shapeId: 'shape:q', title: 'Two' }], { assigneeId: 'nobody-here' })));
        expect(refused.status).toBe(400);
        expect(await itemCount()).toBe(before);
        const next = await createWorkItemsFromCanvas(member, w.canvas!, body([{ shapeId: 'shape:r', title: 'After the refusal' }]));
        const last = await prisma.workItem.findFirstOrThrow({ where: { tenantId, projectId: w.project }, orderBy: { number: 'desc' } });
        expect(next.items[0]!.workItemId).toBe(last.id);
    });

    it("takes a bill of materials line's row on an electrical design, and answers it by its key (4.6d, decision 409)", async () => {
        const out = await createWorkItemsFromCanvas(
            member,
            w.design!,
            body([
                { shapeId: 'shape:inv1', title: 'Install INV1' },
                { line: 'breaker-0a1b2c3d', title: 'Supply 2 × Breaker' },
            ]),
        );
        expect(out.items.map((i) => [i.shapeId ?? null, i.line ?? null, i.title])).toEqual([
            ['shape:inv1', null, 'Install INV1'],
            [null, 'breaker-0a1b2c3d', 'Supply 2 × Breaker'],
        ]);
        const before = await itemCount();
        // A line belongs to an electrical design alone; one line once.
        expect(await reasonOf(createWorkItemsFromCanvas(member, w.canvas!, body([{ shapeId: 'shape:a2', title: 'A' }, { line: 'fuse-00000000', title: 'B' }])))).toMatchObject({
            status: 400, reason: 'LINE_NOT_ELECTRICAL', row: 1,
        });
        expect(await reasonOf(createWorkItemsFromCanvas(member, w.design!, body([{ line: 'fuse-00000000', title: 'A' }, { line: 'fuse-00000000', title: 'B' }])))).toMatchObject({
            status: 400, reason: 'SHAPE_REPEATED', row: 1, line: 'fuse-00000000',
        });
        expect(await itemCount()).toBe(before);
        // The schema takes a line key of its own shape only.
        expect(() => body([{ line: 'Breaker 25 A', title: 'x' }])).toThrow();
    });

    it('takes a canvas only: a text page is 400, an archived project\'s canvas 409, a deleted canvas 404', async () => {
        expect(await reasonOf(createWorkItemsFromCanvas(member, w.text!, body([{ shapeId: 'shape:t', title: 'x' }])))).toMatchObject({ status: 400, reason: 'NOT_A_CANVAS' });
        expect(await reasonOf(createWorkItemsFromCanvas(member, w.archivedCanvas!, body([{ shapeId: 'shape:t', title: 'x' }])))).toMatchObject({ status: 409, reason: 'PROJECT_ARCHIVED' });
        const gone = await createPage(owner, { projectId: null, title: 'Gone', kind: 'CANVAS' });
        await deletePage(owner, gone.id);
        expect((await reasonOf(createWorkItemsFromCanvas(member, gone.id, body([{ shapeId: 'shape:t', title: 'x' }])))).status).toBe(404);
        // Into an archived project: the create path's own refusal.
        expect(await reasonOf(createWorkItemsFromCanvas(member, w.canvas!, body([{ shapeId: 'shape:t', title: 'x' }], { projectId: w.archived })))).toMatchObject({ status: 409 });
    });

    it('asks pages.edit and projects.view past the route\'s key, each refusal audited; a viewer is refused by work_items.create', async () => {
        const grants = getPermissionsForRole('MEMBER');
        const noPagesEdit = { ...member, requestId: `${TAG}-nopages`, appPermissions: { ...grants, pages: { ...grants.pages, edit: false } } };
        const noProjects = { ...member, requestId: `${TAG}-noprojects`, appPermissions: { ...grants, projects: { ...grants.projects, view: false } } };
        const before = await itemCount();
        expect((await reasonOf(createWorkItemsFromCanvas(noPagesEdit, w.canvas!, body([{ shapeId: 'shape:z', title: 'x' }])))).status).toBe(403);
        expect((await reasonOf(createWorkItemsFromCanvas(noProjects, w.canvas!, body([{ shapeId: 'shape:z', title: 'x' }])))).status).toBe(403);
        expect((await reasonOf(createWorkItemsFromCanvas(viewer, w.canvas!, body([{ shapeId: 'shape:z', title: 'x' }])))).status).toBe(403);
        expect(await itemCount()).toBe(before);
        const denials = await prisma.auditLog.findMany({ where: { tenantId, action: 'AUTHZ_DENIED', entityId: w.canvas } });
        expect(denials.map((d) => (d.detailsJson as { reason?: string }).reason).sort()).toEqual(['CANVAS_EDIT_REQUIRED', 'PROJECTS_VIEW_REQUIRED']);
    });

    it('the route answers 201 with the pairs, and refuses more than 100 rows at the schema', async () => {
        mockAuth.mockImplementation(async () => ({
            user: { id: member.userId, email: `max-${TAG}@example.test`, name: 'max', image: null, role: 'MEMBER', tenantId, memberships: [{ slug: TAG, role: 'MEMBER', tenantId }], orgMemberships: [], mfaPendingTenantIds: [] },
            expires: new Date(Date.now() + 3_600_000).toISOString(),
        }));
        const { POST } = await import('@/app/api/t/[tenantSlug]/pages/[pageId]/canvas/work-items/route');
        const call = (payload: unknown) =>
            POST(
                new NextRequest(`http://localhost/api/t/${TAG}/pages/${w.canvas}/canvas/work-items`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.7.7', 'sec-fetch-site': 'same-origin' },
                    body: JSON.stringify(payload),
                }),
                { params: Promise.resolve({ tenantSlug: TAG, pageId: w.canvas! }) },
            );
        const ok = await call({ projectId: w.project, typeId: w.type, items: [{ shapeId: 'shape:route', title: 'Through the route' }] });
        expect(ok.status).toBe(201);
        const json = (await ok.json()) as { items: Array<{ shapeId: string; workItemId: string; key: string }> };
        expect(json.items).toEqual([expect.objectContaining({ shapeId: 'shape:route', key: expect.stringMatching(/^CAN-\d+$/) })]);
        const tooMany = await call({ projectId: w.project, typeId: w.type, items: Array.from({ length: 101 }, (_, i) => ({ shapeId: `shape:n${i}`, title: `n${i}` })) });
        expect(tooMany.status).toBe(400);
        const notAShape = await call({ projectId: w.project, typeId: w.type, items: [{ shapeId: 'binding:x', title: 'x' }] });
        expect(notAShape.status).toBe(400);
    });

    it('the audit chain verifies', async () => {
        expect((await verifyAuditChain(tenantId)).valid).toBe(true);
    });
});
