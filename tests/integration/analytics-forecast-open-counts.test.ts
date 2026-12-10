/**
 * The forecast's open items per project against a real Postgres (sub-phase
 * 3.6c; owner decision 557, issue #166).
 *
 * `WorkItemRepository.openCountsByProject` counts each project's open items
 * with one index probe per project in the scope (a `LATERAL` sub-select over
 * the visible, live, unarchived projects), applying the forecast's item
 * filters in the probe itself; a filter it does not apply keeps the grouped
 * read under the list's own `where`. Either way the answer must be the one the
 * list's `where` gives: here a reference, a grouped count under `_buildWhere`
 * (3.6c's read, as it stood before the probe), is compared with it over
 * random visibility and random filters on a fixed set of items covering every
 * column the probe reads (deleted items, closed and cancelled ones, an
 * archived and a deleted project, sub-items, cycles, milestones, goals,
 * assignees, creators, waiting on, types, priorities and a label).
 *
 * Written fresh for Islestone.
 */
import fc from 'fast-check';
import type { PrismaClient, WorkflowStateCategory, WorkItemPriority } from '@prisma/client';

import type { ProjectVisibility } from '@/app-layer/policies/project-visibility';
import { WorkItemRepository, type WorkItemFilters } from '@/app-layer/repositories/WorkItemRepository';
import type { RequestContext } from '@/app-layer/types';
import { createCycle } from '@/app-layer/usecases/cycle';
import { createGoal } from '@/app-layer/usecases/goal';
import { createLabel } from '@/app-layer/usecases/label';
import { createMilestone } from '@/app-layer/usecases/milestone';
import { createProject, deleteProject, setProjectArchived } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { createWorkItem, deleteWorkItem } from '@/app-layer/usecases/work-item';
import { createWorkItemType, listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `ocnt${Date.now().toString(36)}`;
const PRIORITIES: WorkItemPriority[] = ['NONE', 'URGENT', 'HIGH', 'MEDIUM', 'LOW'];
const CATEGORIES: WorkflowStateCategory[] = ['BACKLOG', 'UNSTARTED', 'STARTED', 'DONE', 'CANCELLED'];

/** A day `n` days from today, date-only (a cycle must not end in the past). */
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

/** 3.6c's read before decision 557: one grouped count under the list's own `where`, the reference. */
async function reference(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, filters: WorkItemFilters, today: Date) {
    const where = WorkItemRepository._buildWhere(ctx, v, { ...filters, includeArchived: false }, null, today);
    const rows = await db.workItem.groupBy({
        by: ['projectId'],
        where: { AND: [where, { tenantId: ctx.tenantId, deletedAt: null, stateCategory: { in: ['BACKLOG', 'UNSTARTED', 'STARTED'] } }] },
        _count: { _all: true },
        orderBy: { projectId: 'asc' },
    });
    return rows.map((r) => ({ projectId: r.projectId, count: r._count._all }));
}

describeFn("the forecast's open items per project (decision 557)", () => {
    let prisma: PrismaClient;
    let owner: RequestContext;
    let member: RequestContext;
    const ids = {
        projects: [] as string[],
        teams: [] as string[],
        types: [] as string[],
        cycles: [] as string[],
        milestones: [] as string[],
        goals: [] as string[],
        parents: [] as string[],
        users: [] as string[],
        label: '',
    };

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        const tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        const people: RequestContext[] = [];
        for (const role of ['OWNER', 'MEMBER'] as const) {
            const u = await prisma.user.create({ data: { email: `${role.toLowerCase()}-${TAG}@example.test`, name: role } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            people.push(makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-${role}` }));
            ids.users.push(u.id);
        }
        [owner, member] = people as [RequestContext, RequestContext];
        for (const name of ['Core', 'Edge']) ids.teams.push((await createTeam(owner, { name })).id);
        ids.types.push((await listWorkItemTypes(owner))[0]!.id, (await createWorkItemType(owner, { name: `Chore ${TAG}` })).id);
        ids.label = (await createLabel(owner, { name: 'Bug' })).id;
        for (const [teamId, name, prefix] of [
            [ids.teams[0]!, 'Platform', 'PLT'],
            [ids.teams[0]!, 'Web', 'WEB'],
            [ids.teams[1]!, 'Mobile', 'MOB'],
            [ids.teams[1]!, 'Archived', 'ARC'],
            [ids.teams[0]!, 'Deleted', 'DEL'],
        ] as const) {
            ids.projects.push((await createProject(owner, { teamId, name, keyPrefix: prefix })).id);
        }
        for (const [i, teamId] of ids.teams.entries()) ids.cycles.push((await createCycle(owner, { teamId, name: `C${i}`, startsOn: day(1), endsOn: day(14) })).id);
        for (const projectId of ids.projects.slice(0, 3)) ids.milestones.push((await createMilestone(owner, projectId, { name: `M ${projectId.slice(-4)}` })).id);
        for (const title of ['Grow', 'Keep']) ids.goals.push((await createGoal(owner, { title })).id);
        const states = new Map<string, Map<WorkflowStateCategory, string>>();
        for (const teamId of ids.teams) {
            const byCategory = new Map<WorkflowStateCategory, string>();
            for (const s of await prisma.workflowState.findMany({ where: { teamId }, orderBy: { id: 'asc' } })) if (!byCategory.has(s.category)) byCategory.set(s.category, s.id);
            states.set(teamId, byCategory);
        }
        const teamOf = (p: number) => (p === 2 || p === 3 ? ids.teams[1]! : ids.teams[0]!);

        // Items across every column the probe reads, made through the usecase so every invariant holds.
        let n = 0;
        for (let p = 0; p < ids.projects.length; p++) {
            const projectId = ids.projects[p]!;
            const team = teamOf(p);
            for (let k = 0; k < 14; k++) {
                n += 1;
                const category = CATEGORIES[(n * 3 + k) % CATEGORIES.length]!;
                const open = category !== 'DONE' && category !== 'CANCELLED';
                const by = n % 3 === 0 ? member : owner;
                const item = await createWorkItem(by, {
                    projectId,
                    typeId: ids.types[n % 2]!,
                    title: `item ${n}`,
                    stateId: states.get(team)!.get(category)!,
                    priority: PRIORITIES[n % PRIORITIES.length],
                    assigneeId: n % 4 === 0 ? null : ids.users[n % 2],
                    cycleId: n % 3 === 1 ? ids.cycles[team === ids.teams[0] ? 0 : 1] : null,
                    milestoneId: p < 3 && n % 5 !== 0 ? ids.milestones[p] : null,
                    goalId: n % 4 === 1 ? ids.goals[n % 2] : null,
                    waitingOnUserId: open && n % 3 === 2 ? ids.users[(n + 1) % 2] : null,
                    parentId: k > 0 && k % 6 === 0 ? ids.parents[ids.parents.length - 1] : null,
                    labelIds: n % 2 === 0 ? [ids.label] : [],
                });
                if (k === 0) ids.parents.push(item.id);
                if (k === 13) await deleteWorkItem(owner, item.id);
            }
        }
        await setProjectArchived(owner, ids.projects[3]!, true);
        await deleteProject(owner, ids.projects[4]!);
    }, 300_000);

    afterAll(async () => {
        await prisma.$disconnect();
    });

    /** A filter present in one draw of five, so most draws combine a few and still match items. */
    const maybe = <T>(arb: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> =>
        fc.oneof({ arbitrary: fc.constant(undefined), weight: 4 }, { arbitrary: arb, weight: 1 });

    /** An id list filter as the list sends it: one or several of these values, comma-joined, sometimes with `none`. */
    const idList = (values: () => string[], none = false) =>
        maybe(
            fc
                .subarray([...values(), 'missing-id', ...(none ? ['none'] : [])], { minLength: 1 })
                .map((xs) => xs.join(',')),
        );

    const probeFilters = fc.record(
        {
            projectId: idList(() => ids.projects),
            teamId: idList(() => ids.teams),
            typeId: idList(() => ids.types),
            priority: maybe(fc.subarray(PRIORITIES, { minLength: 1 }).map((xs) => xs.join(','))),
            parentId: maybe(fc.oneof(fc.constant('none'), fc.constantFrom('p0', 'p1', 'p2'))),
            assigneeId: maybe(fc.oneof(fc.constant('none'), fc.constant('u0'), fc.constant('u1'))),
            createdById: maybe(fc.subarray(['u0', 'u1'], { minLength: 1 }).map((xs) => xs.join(','))),
            waitingOnId: maybe(fc.subarray(['u0', 'u1', 'me', 'none'], { minLength: 1 }).map((xs) => xs.join(','))),
            cycleId: idList(() => ids.cycles, true),
            milestoneId: idList(() => ids.milestones, true),
            goalScope: maybe(fc.record({ projectIds: fc.subarray([0, 1, 2]), goalIds: fc.subarray([0, 1]) })),
            initiativeProjectIds: maybe(fc.subarray([0, 1, 2, 3, 4])),
            // One draw in six goes through a filter the probe does not apply (the grouped read).
            labelId: fc.integer({ min: 0, max: 5 }).map((n) => (n === 0 ? 'label' : undefined)),
        },
        { requiredKeys: [] },
    );

    /** The arbitrary's placeholders made real ids (the ids exist only once `beforeAll` has run). */
    function realFilters(raw: Record<string, unknown>): WorkItemFilters {
        const user = (x: string) => (x === 'u0' ? ids.users[0]! : x === 'u1' ? ids.users[1]! : x);
        const f: WorkItemFilters = { customFields: [] };
        for (const [key, value] of Object.entries(raw)) {
            if (value === undefined) continue;
            if (key === 'parentId') f.parentId = value === 'none' ? 'none' : ids.parents[Number(String(value).slice(1))]!;
            else if (key === 'assigneeId') f.assigneeId = value === 'none' ? 'none' : user(String(value));
            else if (key === 'createdById' || key === 'waitingOnId') f[key] = String(value).split(',').map(user).join(',');
            else if (key === 'goalScope') {
                const g = value as { projectIds: number[]; goalIds: number[] };
                f.goalScope = { projectIds: g.projectIds.map((i) => ids.projects[i]!), goalIds: g.goalIds.map((i) => ids.goals[i]!) };
                f.goalId = ids.goals[0]!;
            } else if (key === 'initiativeProjectIds') {
                f.initiativeProjectIds = (value as number[]).map((i) => ids.projects[i]!);
                f.initiativeId = 'an-initiative';
            } else if (key === 'labelId') f.labelId = ids.label;
            else (f as Record<string, unknown>)[key] = value;
        }
        return f;
    }

    const visibility = fc.oneof(fc.constant<ProjectVisibility>({ kind: 'ALL' }), fc.subarray([0, 1, 2, 3, 4]).map((xs): ProjectVisibility => ({ kind: 'GRANTED', projectIds: xs.map(String) })));

    it('answers what the list\'s where answers, on random visibility and filters, for the probe and the grouped read alike', async () => {
        const today = new Date();
        let probed = 0;
        let grouped = 0;
        let answered = 0;
        await fc.assert(
            fc.asyncProperty(probeFilters, visibility, async (raw, rawV) => {
                const filters = realFilters(raw);
                const v: ProjectVisibility = rawV.kind === 'ALL' ? rawV : { kind: 'GRANTED', projectIds: rawV.projectIds.map((i) => ids.projects[Number(i)]!) };
                if (filters.labelId) grouped += 1;
                else probed += 1;
                await runInTenantContext(member, async (db) => {
                    const expected = await reference(db, member, v, filters, today);
                    const actual = await WorkItemRepository.openCountsByProject(db, member, v, filters, null, today);
                    expect(actual).toEqual(expected);
                    if (expected.length > 0) answered += 1;
                });
            }),
            { numRuns: 200 },
        );
        // Both paths were exercised, the probe most.
        expect(probed).toBeGreaterThan(100);
        expect(grouped).toBeGreaterThan(0);
        // And not only on filters that match nothing.
        expect(answered).toBeGreaterThan(40);
    }, 120_000);

    it('leaves out deleted items, closed items and archived or deleted projects, and answers the open items of each live project', async () => {
        await runInTenantContext(owner, async (db) => {
            const all = await WorkItemRepository.openCountsByProject(db, owner, { kind: 'ALL' }, { customFields: [] }, null, new Date());
            expect(all.map((r) => r.projectId)).toEqual(ids.projects.slice(0, 3).sort());
            expect(all.every((r) => r.count > 0)).toBe(true);
            const live = await prisma.workItem.groupBy({
                by: ['projectId'],
                where: { projectId: { in: ids.projects.slice(0, 3) }, deletedAt: null, stateCategory: { in: ['BACKLOG', 'UNSTARTED', 'STARTED'] } },
                _count: { _all: true },
                orderBy: { projectId: 'asc' },
            });
            expect(all).toEqual(live.map((r) => ({ projectId: r.projectId, count: r._count._all })));
            // Nothing visible, nothing counted.
            expect(await WorkItemRepository.openCountsByProject(db, owner, { kind: 'GRANTED', projectIds: [] }, {}, null, new Date())).toEqual([]);
        });
    });
});
