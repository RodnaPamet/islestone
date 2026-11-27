/**
 * The timeline workspace (Hardening H3; docs/porting/maps/3.1.md,
 * "Performance: the 5,000-item timeline"; issue #73): `perf-<shape>-timeline`,
 * its configuration through the usecases (`seedConfiguration`), a second team
 * calendar, the measured workspace's heavy member invited (so the harness's
 * one signed-in session reaches it, `scripts/perf/run.mjs`), and the planned
 * items (`timeline-plan.ts`) written in bulk; then its verification.
 */
import type { PrismaClient } from '@prisma/client';

import { resolveMemberContext } from '../../src/app-layer/context-system';
import { createInviteToken, redeemInvite } from '../../src/app-layer/usecases/tenant-invites';
import { getWorkItemTimeline } from '../../src/app-layer/usecases/work-item-timeline';
import { addTeamHolidays, setTeamWorkingCalendar } from '../../src/app-layer/usecases/working-calendar';
import { prisma } from '../../src/lib/prisma';
import { hashForLookup } from '../../src/lib/security/encryption';

import { seedProjectBulk } from './bulk';
import { stream } from './random';
import type { Shape } from './shapes';
import { longestChain, planTimelineProject, TIMELINE_RATIOS, timelineShape, timelineSlug } from './timeline-plan';
import { dayKey, DAY_MS, seedConfiguration, type SeedEnv } from './workspace';

export { timelineSlug } from './timeline-plan';

/** Seed the timeline workspace of a shape (configuration through the usecases, items in bulk). */
export async function seedTimelineWorkspace(env: SeedEnv, bulk: PrismaClient, shape: Shape, heavyEmail: string): Promise<void> {
    const slug = timelineSlug(shape);
    const ws = await seedConfiguration(env, bulk, timelineShape(shape), slug);
    // The second team's calendar (the first has the workspace's): Sunday to Thursday, with its own holidays.
    const second = ws.teams[1]!;
    await setTeamWorkingCalendar(ws.owner, second.id, { timeZone: 'Asia/Jerusalem', workingWeekdays: [7, 1, 2, 3, 4] });
    await addTeamHolidays(ws.owner, second.id, {
        holidays: Array.from({ length: 8 }, (_, i) => ({ day: dayKey(new Date(env.anchor.getTime() + (i * 45 - 150) * DAY_MS)), name: `Second team day off ${i + 1}` })),
    });
    // The measured workspace's heavy member, so the harness's session reaches this workspace too.
    const heavy = await prisma.user.findFirst({ where: { emailHash: hashForLookup(heavyEmail) }, select: { id: true } });
    if (!heavy) throw new Error(`seed-scale: the measured workspace's heavy member ${heavyEmail} is missing`);
    const { invite } = await createInviteToken(ws.owner, { email: heavyEmail, role: 'MEMBER' });
    await redeemInvite({ token: invite.token, userId: heavy.id, userEmail: heavyEmail });

    const project = ws.projects[0]!;
    const team = ws.teams.find((t) => t.id === project.teamId)!;
    const plans = planTimelineProject(stream(env.seed, `${slug}:items:${project.keyPrefix}`), {
        size: project.size,
        anchor: env.anchor,
        assignable: ws.writers.length,
        members: ws.members.length,
        writers: ws.writers.length,
        labels: ws.labelIds.length,
        pastCycles: team.cycles.filter((c) => c.past).length,
        cycles: team.cycles.length,
        milestones: project.milestones.length,
    });
    await seedProjectBulk(env, bulk, ws, project, plans, plans.length);
    env.log(`  ${slug}: ${plans.length} items, ${plans.reduce((s, p) => s + p.blocks.length, 0)} relations`);
}

export interface TimelineReport {
    slug: string;
    items: number;
    relations: number;
    /** Items on the longest BLOCKS chain. */
    longestChain: number;
    deepestSubItem: number;
    datedShare: number;
    /** What the timeline read answered, as the heavy member: its scope rows, and whether the engine scheduled them. */
    timelineRows: number;
    scheduled: boolean;
}

class TimelineCheckError extends Error {}
function check(ok: boolean, what: string): void {
    if (!ok) throw new TimelineCheckError(`seed-scale verify: ${what}`);
}

/** The timeline workspace holds the map's shape, and the timeline read schedules all of it as the heavy member. */
export async function verifyTimelineWorkspace(bulk: PrismaClient, shape: Shape, heavyEmail: string): Promise<TimelineReport> {
    const slug = timelineSlug(shape);
    const size = shape.timeline!;
    const tenant = await prisma.tenant.findUnique({ where: { slug }, select: { id: true } });
    check(tenant !== null, `workspace ${slug} is missing`);
    const tenantId = tenant!.id;
    const items = await bulk.workItem.count({ where: { tenantId, deletedAt: null } });
    const dated = await bulk.workItem.count({ where: { tenantId, OR: [{ dueDate: { not: null } }, { startDate: { not: null } }] } });
    const edges = await bulk.workItemRelation.findMany({ where: { tenantId, type: 'BLOCKS' }, select: { fromId: true, toId: true } }); // guardrail-allow: unbounded — the one project's edges, about one an item
    const depths = await bulk.$queryRawUnsafe<Array<{ d: number }>>(
        `WITH RECURSIVE t AS (
             SELECT "id", 0 AS d FROM "WorkItem" WHERE "tenantId" = $1 AND "parentId" IS NULL
             UNION ALL SELECT w."id", t.d + 1 FROM "WorkItem" w JOIN t ON w."parentId" = t."id" WHERE w."tenantId" = $1 AND t.d < 10)
         SELECT max(d)::int AS d FROM t`,
        tenantId,
    );
    const longest = longestChain(edges);
    const deepest = depths[0]?.d ?? 0;
    check(items === size, `${slug} holds ${items} live items, the shape ${size}`);
    check(edges.length > size * 0.9 && edges.length <= size * 1.1, `${slug}: ${edges.length} BLOCKS edges for ${size} items (about one each)`);
    check(longest <= TIMELINE_RATIOS.maxChain && longest >= Math.min(20, size / 10), `${slug}: the longest chain holds ${longest} items (at most ${TIMELINE_RATIOS.maxChain})`);
    check(deepest === TIMELINE_RATIOS.maxDepth, `${slug}: sub-items reach depth ${deepest}, not ${TIMELINE_RATIOS.maxDepth}`);
    check(dated > size * 0.8 && dated < size * 0.9, `${slug}: ${dated} of ${size} items dated (about 85 %)`);

    // The read the scenarios measure: every item a scope row, and the engine schedules them (no cycle, not too large).
    const heavy = await prisma.user.findFirst({ where: { emailHash: hashForLookup(heavyEmail) }, select: { id: true } });
    check(heavy !== null, `${heavyEmail} is missing`);
    const ctx = await resolveMemberContext({ tenantId, userId: heavy!.id, job: 'seed-scale-verify' });
    check(ctx !== null, `${heavyEmail} is not a member of ${slug}`);
    const project = await bulk.project.findFirst({ where: { tenantId }, select: { id: true } });
    const read = await getWorkItemTimeline(ctx!, { projectId: project!.id });
    const timelineRows = read.rows.filter((r) => !r.context).length;
    check(timelineRows === size, `${slug}: the timeline read ${timelineRows} scope rows of ${size}`);
    check(read.schedule.ok, `${slug}: the engine refused the timeline (${read.schedule.ok ? '' : read.schedule.error})`);
    return { slug, items, relations: edges.length, longestChain: longest, deepestSubItem: deepest, datedShare: dated / size, timelineRows, scheduled: read.schedule.ok };
}
