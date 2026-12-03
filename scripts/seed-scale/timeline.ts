/**
 * The timeline project in the sibling workspace (Hardening H3;
 * docs/porting/maps/3.1.md, "Performance: the 5,000-item timeline"; issue
 * #73): the measured workspace's heavy member is invited to the sibling, so
 * the harness's one signed-in session reaches the project
 * (`scripts/perf/run.mjs`), and the project is verified: the map's shape, and
 * the timeline read scheduling every item as that member. Its plan is
 * `timeline-plan.ts`; `seed.ts` writes it like any other project.
 */
import type { PrismaClient } from '@prisma/client';

import { resolveMemberContext } from '../../src/app-layer/context-system';
import { createInviteToken, redeemInvite } from '../../src/app-layer/usecases/tenant-invites';
import { getWorkItemTimeline } from '../../src/app-layer/usecases/work-item-timeline';
import { prisma } from '../../src/lib/prisma';
import { hashForLookup } from '../../src/lib/security/encryption';
import { computeTimelineSchedule } from '../../src/lib/work-items/timeline';

import type { Shape } from './shapes';
import { longestChain, TIMELINE_RATIOS } from './timeline-plan';
import type { SeedWorkspace } from './workspace';

export { siblingShape } from './timeline-plan';

/** The key prefix of the sibling's timeline project: its first project. */
export const TIMELINE_PROJECT_PREFIX = 'AA';

/** Invite the measured workspace's heavy member to the sibling, as a member, through the invitation usecases. */
export async function inviteHeavyMember(ws: SeedWorkspace, heavyEmail: string): Promise<void> {
    const heavy = await prisma.user.findFirst({ where: { emailHash: hashForLookup(heavyEmail) }, select: { id: true } });
    if (!heavy) throw new Error(`seed-scale: the measured workspace's heavy member ${heavyEmail} is missing`);
    const { invite } = await createInviteToken(ws.owner, { email: heavyEmail, role: 'MEMBER' });
    await redeemInvite({ token: invite.token, userId: heavy.id, userEmail: heavyEmail });
}

export interface TimelineReport {
    slug: string;
    keyPrefix: string;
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

/** The sibling's timeline project holds the map's shape, and the timeline read schedules all of it as the heavy member. */
export async function verifyTimelineProject(bulk: PrismaClient, shape: Shape, slug: string, heavyEmail: string): Promise<TimelineReport> {
    const size = shape.timeline!;
    const tenant = await prisma.tenant.findUnique({ where: { slug }, select: { id: true } });
    check(tenant !== null, `workspace ${slug} is missing`);
    const tenantId = tenant!.id;
    const project = await bulk.project.findFirst({ where: { tenantId, keyPrefix: TIMELINE_PROJECT_PREFIX }, select: { id: true } });
    check(project !== null, `${slug} has no timeline project ${TIMELINE_PROJECT_PREFIX}`);
    const projectId = project!.id;
    const items = await bulk.workItem.count({ where: { tenantId, projectId, deletedAt: null } });
    const dated = await bulk.workItem.count({ where: { tenantId, projectId, OR: [{ dueDate: { not: null } }, { startDate: { not: null } }] } });
    const edges = await bulk.$queryRawUnsafe<Array<{ fromId: string; toId: string }>>(
        `SELECT r."fromId", r."toId" FROM "WorkItemRelation" r
           JOIN "WorkItem" a ON a."id" = r."fromId" JOIN "WorkItem" b ON b."id" = r."toId"
          WHERE r."tenantId" = $1 AND r."type" = 'BLOCKS' AND a."projectId" = $2 AND b."projectId" = $2`,
        tenantId,
        projectId,
    );
    const depths = await bulk.$queryRawUnsafe<Array<{ d: number }>>(
        `WITH RECURSIVE t AS (
             SELECT "id", 0 AS d FROM "WorkItem" WHERE "tenantId" = $1 AND "projectId" = $2 AND "parentId" IS NULL
             UNION ALL SELECT w."id", t.d + 1 FROM "WorkItem" w JOIN t ON w."parentId" = t."id" WHERE w."tenantId" = $1 AND t.d < 10)
         SELECT max(d)::int AS d FROM t`,
        tenantId,
        projectId,
    );
    const longest = longestChain(edges);
    const deepest = depths[0]?.d ?? 0;
    check(items === size, `${slug}'s timeline project holds ${items} live items, the shape ${size}`);
    check(edges.length > size * 0.9 && edges.length <= size * 1.1, `${slug}: ${edges.length} BLOCKS edges in the timeline project for ${size} items (about one each)`);
    check(longest <= TIMELINE_RATIOS.maxChain && longest >= Math.min(20, size / 10), `${slug}: the longest chain holds ${longest} items (at most ${TIMELINE_RATIOS.maxChain})`);
    check(deepest === TIMELINE_RATIOS.maxDepth, `${slug}: sub-items reach depth ${deepest}, not ${TIMELINE_RATIOS.maxDepth}`);
    // About 85 % dated: three standard deviations of the draw for this size, plus 3 points for the summaries,
    // which take their dated sub-items' span (0.805 to 0.895 for 5,000 items, wider for the mini shape's 300).
    const datedTolerance = 0.03 + 3 * Math.sqrt((TIMELINE_RATIOS.dated * (1 - TIMELINE_RATIOS.dated)) / size);
    check(Math.abs(dated / size - TIMELINE_RATIOS.dated) <= datedTolerance, `${slug}: ${dated} of ${size} items dated (about 85 %)`);

    // The read the scenarios measure: every item a scope row, and the engine schedules them (no cycle, not too large).
    const heavy = await prisma.user.findFirst({ where: { emailHash: hashForLookup(heavyEmail) }, select: { id: true } });
    check(heavy !== null, `${heavyEmail} is missing`);
    const ctx = await resolveMemberContext({ tenantId, userId: heavy!.id, job: 'seed-scale-verify' });
    check(ctx !== null, `${heavyEmail} is not a member of ${slug}`);
    const read = await getWorkItemTimeline(ctx!, { projectId });
    const timelineRows = read.rows.filter((r) => !r.context).length;
    check(timelineRows === size, `${slug}: the timeline read ${timelineRows} scope rows of ${size}`);
    // The read carries no schedule (decision 418); the browser runs this same function over it.
    const schedule = computeTimelineSchedule(read);
    check(schedule.ok, `${slug}: the engine refused the timeline (${schedule.ok ? '' : schedule.error})`);
    return {
        slug,
        keyPrefix: TIMELINE_PROJECT_PREFIX,
        items,
        relations: edges.length,
        longestChain: longest,
        deepestSubItem: deepest,
        datedShare: dated / size,
        timelineRows,
        scheduled: schedule.ok,
    };
}
