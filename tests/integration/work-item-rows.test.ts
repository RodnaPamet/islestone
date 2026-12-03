/**
 * The rows read and the list's `ids` filter (sub-phase 4.3a; owner decision
 * 430; docs/live-updates.md, "Placing a changed item").
 *
 *   - `getWorkItemRows`: each id answered with its list row (the list's own
 *     DTO, archived projects' items included) or `{ id, access: 'none' }`
 *     alike for a deleted, missing or another workspace's item; at most 100
 *     ids (400 `TOO_MANY_ROWS`); a guest holds no key (403); nothing audited.
 *   - The list's `ids` filter: the list's own `where` with the ids added, so
 *     an id the other filters exclude is not answered; at most 100 well-formed
 *     ids (400 `TOO_MANY_IDS`).
 *
 * No new table, so nothing joins `ISOLATION_TESTED`.
 */
import type { PrismaClient, Role } from '@prisma/client';

import type { RequestContext } from '@/app-layer/types';
import { createProject, setProjectArchived } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { createWorkItem, deleteWorkItem, listWorkItems } from '@/app-layer/usecases/work-item';
import { getWorkItemRows } from '@/app-layer/usecases/work-item-rows';
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { AppError } from '@/lib/errors/types';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `wrw${Date.now().toString(36)}`;
const ROLES: readonly Role[] = ['OWNER', 'MEMBER', 'GUEST'];

async function refusal(p: Promise<unknown>): Promise<{ status: number; reason?: string }> {
    try {
        await p;
    } catch (err) {
        if (err instanceof AppError) return { status: err.status, reason: (err.details as { reason?: string } | undefined)?.reason };
        throw err;
    }
    throw new Error('expected a refusal');
}

describeFn('the rows read and the ids filter (4.3a)', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    const ctxs = {} as Record<Role, RequestContext>;
    const ids: Record<string, string> = {};

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        for (const role of ROLES) {
            const u = await prisma.user.create({ data: { email: `${role.toLowerCase()}-${TAG}@example.test`, name: role } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            ctxs[role] = makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-${role}` });
        }
        const owner = ctxs.OWNER;
        const teamId = (await createTeam(owner, { name: 'Core' })).id;
        const typeId = (await listWorkItemTypes(owner))[0]!.id;
        const projectId = (await createProject(owner, { teamId, name: 'Platform', keyPrefix: 'PLT' })).id;
        const archivedId = (await createProject(owner, { teamId, name: 'Old', keyPrefix: 'OLD' })).id;
        ids.project = projectId;
        ids.live = (await createWorkItem(owner, { projectId, typeId, title: 'Live', priority: 'HIGH' })).id;
        ids.low = (await createWorkItem(owner, { projectId, typeId, title: 'Low', priority: 'LOW' })).id;
        ids.gone = (await createWorkItem(owner, { projectId, typeId, title: 'Gone' })).id;
        ids.archived = (await createWorkItem(owner, { projectId: archivedId, typeId, title: 'Archived' })).id;
        await deleteWorkItem(owner, ids.gone!);
        await setProjectArchived(owner, archivedId, true);

        // Another workspace's item: its id is never answered here.
        const other = (await createTenantWithDek({ name: `${TAG}o`, slug: `${TAG}o` })).id;
        const u = await prisma.user.create({ data: { email: `owner-${TAG}o@example.test`, name: 'Other' } });
        await prisma.tenantMembership.create({ data: { tenantId: other, userId: u.id, role: 'OWNER' } });
        const otherOwner = makeRequestContext('OWNER', { tenantId: other, userId: u.id, tenantSlug: `${TAG}o`, requestId: `${TAG}-oo` });
        const otherTeam = (await createTeam(otherOwner, { name: 'Core' })).id;
        const otherType = (await listWorkItemTypes(otherOwner))[0]!.id;
        const otherProject = (await createProject(otherOwner, { teamId: otherTeam, name: 'Theirs', keyPrefix: 'THR' })).id;
        ids.foreign = (await createWorkItem(otherOwner, { projectId: otherProject, typeId: otherType, title: 'Theirs' })).id;
    });

    afterAll(async () => {
        await resetDatabase(prisma);
    });

    it('answers each id with its list row, or "none" alike for a deleted, missing or foreign item; nothing audited', async () => {
        const before = await prisma.auditLog.count({ where: { tenantId } });
        const { rows } = await getWorkItemRows(ctxs.MEMBER, [ids.live!, ids.gone!, 'missing', ids.foreign!, ids.archived!, ids.live!]);
        // Each id once, in the order asked.
        expect(rows.map((r) => r.id)).toEqual([ids.live, ids.gone, 'missing', ids.foreign, ids.archived]);
        expect(rows[0]).toMatchObject({ id: ids.live, access: 'read', key: expect.stringMatching(/^PLT-\d+$/), title: 'Live', priority: 'HIGH', projectId: ids.project });
        // The list's own row: the same fields `GET /work-items` answers.
        const listed = (await listWorkItems(ctxs.MEMBER, { projectId: ids.project })).items.find((i) => i.id === ids.live)!;
        expect(rows[0]).toEqual({ ...listed, access: 'read' });
        for (const r of rows.slice(1, 4)) expect(r).toEqual({ id: r.id, access: 'none' });
        // An archived project's item is readable, as on the detail.
        expect(rows[4]).toMatchObject({ id: ids.archived, access: 'read', title: 'Archived' });
        expect(await prisma.auditLog.count({ where: { tenantId } })).toBe(before);
    });

    it('refuses more than 100 ids, and a guest (no key)', async () => {
        const many = Array.from({ length: 101 }, (_, i) => `id${i}`);
        await expect(refusal(getWorkItemRows(ctxs.MEMBER, many))).resolves.toEqual({ status: 400, reason: 'TOO_MANY_ROWS' });
        await expect(getWorkItemRows(ctxs.MEMBER, many.slice(0, 100))).resolves.toEqual({ rows: many.slice(0, 100).map((id) => ({ id, access: 'none' })) });
        expect((await refusal(getWorkItemRows(ctxs.GUEST, [ids.live!]))).status).toBe(403);
        await expect(getWorkItemRows(ctxs.MEMBER, [])).resolves.toEqual({ rows: [] });
    });

    it("the list's ids filter: the list's own where with the ids added", async () => {
        const asked = [ids.live!, ids.low!, ids.gone!, ids.foreign!, ids.archived!].join(',');
        const all = await listWorkItems(ctxs.MEMBER, { ids: asked });
        // Deleted, foreign and (without includeArchived) archived items are not in the list.
        expect(all.items.map((i) => i.id).sort()).toEqual([ids.live, ids.low].sort());
        const high = await listWorkItems(ctxs.MEMBER, { ids: asked, priority: 'HIGH' });
        expect(high.items.map((i) => i.id)).toEqual([ids.live]);
        const archived = await listWorkItems(ctxs.MEMBER, { ids: asked, includeArchived: true });
        expect(archived.items.map((i) => i.id).sort()).toEqual([ids.live, ids.low, ids.archived].sort());
        // An empty parameter is no filter.
        expect((await listWorkItems(ctxs.MEMBER, { ids: '' })).items.length).toBe(2);
    });

    it('refuses more than 100 ids and a malformed id in the filter', async () => {
        const many = Array.from({ length: 101 }, (_, i) => `id${i}`).join(',');
        await expect(refusal(listWorkItems(ctxs.MEMBER, { ids: many }))).resolves.toEqual({ status: 400, reason: 'IDS_FILTER_INVALID' });
        await expect(refusal(listWorkItems(ctxs.MEMBER, { ids: `${ids.live},a b` }))).resolves.toEqual({ status: 400, reason: 'IDS_FILTER_INVALID' });
    });
});
