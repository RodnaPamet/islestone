/**
 * The scale seed's driver (Hardening H2a; docs/performance.md): both
 * workspaces of a shape, then `ANALYZE`, then the verification. Importable,
 * so the integration suite runs it at the `mini` shape; `index.ts` is the
 * command line.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import { seedAttachments } from './attachments';
import { seedAutomations } from './automations';
import { seedChecklists } from './checklists';
import { seedCommentEmail } from './comment-email';
import { seedImports } from './imports';
import { BATCH_SIZE, seedProjectBulk } from './bulk';
import { planProject } from './plan';
import { stream } from './random';
import { seedHistory } from './history';
import { seedPages } from './pages';
import { seedPageReferences } from './references';
import { seedTimeEntries } from './time';
import { seedCapacityAndTimeOff } from './workload';
import { seedProjectSample } from './sample';
import { sampleCount, shapeItemCount, type Shape } from './shapes';
import { verifySeed, type SeedReport } from './verify';
import { inviteHeavyMember, siblingShape, verifyTimelineProject, type TimelineReport } from './timeline';
import { planTimelineProject } from './timeline-plan';
import { existingWorkspace, heavyMemberEmail, seedConfiguration, type SeedEnv } from './workspace';

export const DEFAULT_SEED = 'islestone-h2';

/** The two workspaces of a shape: the measured one and its sibling. */
export function workspaceSlugs(shape: Shape): readonly [string, string] {
    return [`perf-${shape.name}`, `perf-${shape.name}-sibling`];
}

/** The superuser client the bulk writer uses (no extensions: it writes what it was given). */
export function bulkClient(url: string): PrismaClient {
    return new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 4 }) });
}

export interface SeedRun {
    report: SeedReport;
    /** Hardening H3: the sibling's timeline project (`timeline.ts`), when the shape has one. */
    timeline: TimelineReport | null;
    seededSlugs: string[];
    seconds: number;
}

export async function seedScale(opts: {
    shape: Shape;
    seed?: string;
    bulkUrl: string;
    log?: (line: string) => void;
    verifyOnly?: boolean;
    /** Items per bulk batch; defaults to BATCH_SIZE (5,000). */
    batchSize?: number;
}): Promise<SeedRun> {
    const started = Date.now();
    const log = opts.log ?? (() => undefined);
    const now = new Date();
    const env: SeedEnv = {
        seed: opts.seed ?? DEFAULT_SEED,
        anchor: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())),
        log,
        batchSize: opts.batchSize ?? BATCH_SIZE,
    };
    const bulk = bulkClient(opts.bulkUrl);
    const slugs = workspaceSlugs(opts.shape);
    const seededSlugs: string[] = [];
    try {
        const heavyEmail = heavyMemberEmail(slugs[0]);
        for (const [w, slug] of slugs.entries()) {
            if (opts.verifyOnly || (await existingWorkspace(slug, shapeItemCount(opts.shape)))) {
                log(`${slug}: present, not seeded again`);
                continue;
            }
            log(`${slug}: seeding the ${opts.shape.name} shape`);
            // Hardening H3: the sibling's first project is the 5,000-item timeline project, its items taken from
            // its last projects, so both workspaces keep their size and the planner sees what it saw before.
            const timelineHere = w === 1 && opts.shape.timeline !== undefined;
            const ws = await seedConfiguration(env, bulk, timelineHere ? siblingShape(opts.shape) : opts.shape, slug);
            if (timelineHere) await inviteHeavyMember(ws, heavyEmail);
            for (const [p, project] of ws.projects.entries()) {
                const team = ws.teams.find((t) => t.id === project.teamId)!;
                const timeline = timelineHere && p === 0;
                const ctx = {
                    size: project.size,
                    anchor: env.anchor,
                    assignable: ws.writers.length,
                    members: ws.members.length,
                    writers: ws.writers.length,
                    labels: ws.labelIds.length,
                    pastCycles: team.cycles.filter((c) => c.past).length,
                    cycles: team.cycles.length,
                    milestones: project.milestones.length,
                };
                const from = project.size - sampleCount(project.size);
                const rng = stream(env.seed, `${slug}:items:${project.keyPrefix}`);
                // The timeline project's sample blocks nothing: it would add a 41st item in front of a chain of 40.
                const plans = timeline ? planTimelineProject(rng, ctx).map((plan) => (plan.index >= from ? { ...plan, blocks: [] } : plan)) : planProject(rng, ctx);
                const bulkResult = await seedProjectBulk(env, bulk, ws, project, plans, from);
                await seedProjectSample(env, ws, project, plans, from, bulkResult);
            }
            // Sub-phase 3.4b: time entries over the items just written.
            await seedTimeEntries(env, bulk, ws);
            // Sub-phase 3.5b: capacity and time off for the Workload page.
            await seedCapacityAndTimeOff(env, bulk, ws);
            // Sub-phase 4.1a: each project's page tree and the workspace's.
            await seedPages(env, bulk, ws);
            // Issue #137 (decisions 447 and 512): text pages' references and mentions, and canvases with item shapes.
            await seedPageReferences(env, bulk, ws);
            // Sub-phase 4.4b: attachments on items and comments, with their names' vectors.
            await seedAttachments(env, bulk, ws);
            // Sub-phase 4.5b (decision 528): two checklists of the first project and their records, with results and evidence rows.
            await seedChecklists(env, bulk, ws, ws.projects.reduce((n, p) => n + p.size, 0));
            // Sub-phase 5.1d: automation rules and their execution log.
            await seedAutomations(env, bulk, ws, ws.projects.reduce((n, p) => n + p.size, 0));
            // Sub-phase 5.4d (decision 758): comment addresses and received replies, at the map's volume.
            await seedCommentEmail(env, bulk, ws);
            // Sub-phase 5.5a (decision 776): completed imports, one stopped half way, their records and imported changes.
            await seedImports(env, bulk, ws);
            // Sub-phase 3.6a: the record's back-dated year, ending on every item's current picture.
            await seedHistory(env, bulk, ws.tenantId, slug);
            seededSlugs.push(slug);
        }
        if (seededSlugs.length > 0) {
            log('ANALYZE');
            await bulk.$executeRawUnsafe('ANALYZE');
        }
        log('verifying');
        const report = await verifySeed(bulk, opts.shape, slugs);
        const timeline = opts.shape.timeline ? await verifyTimelineProject(bulk, opts.shape, slugs[1], heavyEmail) : null;
        return { report, timeline, seededSlugs, seconds: (Date.now() - started) / 1000 };
    } finally {
        await bulk.$disconnect();
    }
}
