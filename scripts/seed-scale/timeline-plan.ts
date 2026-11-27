/**
 * The timeline project's plan (Hardening H3; docs/porting/maps/3.1.md,
 * "Performance: the 5,000-item timeline"; issue #73): `shape.timeline` items
 * (5,000 at 10k and 100k) shaped for the timeline, seeded as the first project
 * of the measured workspace's sibling (`siblingShape`). Its items are taken
 * from the sibling's last projects, so each workspace keeps its size: a
 * workspace of its own would change the tables' sizes and the share of rows a
 * tenant holds, and with them the planner's choices for the measured
 * workspace (a third workspace of 5,000 items pushed three plan checks over
 * their buffer budgets).
 *
 * The map's shape: about one BLOCKS edge an item, in chains up to 40 long;
 * sub-items to depth 3; dates on 85 % of items. How it holds:
 *
 *   - **Sub-items** hang from an earlier item whose depth is under 3; an item
 *     with sub-items is a summary (decision 186) and carries no edge itself,
 *     so the engine never has an edge to expand into a cycle.
 *   - **Chains.** The leaves, in creation order, are cut into chains of 1 to
 *     40; a leaf's level is its place in its chain (0 to 39). Each chain's
 *     consecutive leaves are joined, and further edges join a leaf to a leaf
 *     of a nearby chain at a higher level, until there are about as many
 *     edges as items. Every edge climbs a level, so the graph is acyclic and
 *     its longest path has at most 40 items.
 *   - **Dates** follow each chain: a chain starts in the 200 days before the
 *     run day and each leaf starts a day or two after the one before it ends;
 *     a summary spans its dated sub-items. A dated item past the run day is
 *     mostly Done; one under way is In progress; the rest are Backlog or Todo
 *     (about 40 % Done, 11 % In progress, 45 % open, 3 % Cancelled: near the
 *     generic mix, so the sibling's back-dated record keeps its completions).
 *   - Everything else (titles, descriptions, comments, people, labels,
 *     fields, half the items in a cycle) is the generic plan's, so the
 *     sibling's other tables and its back-dated record keep their volumes
 *     too; nothing is deleted, so all 5,000 are on the timeline.
 *
 * Pure: `timeline.ts` and `seed.ts` seed and verify it.
 */
import { planProject, type ItemPlan, type PlanContext, type StateName } from './plan';
import type { Rng } from './random';
import { RATIOS, type Shape } from './shapes';

const DAY_MS = 86_400_000;
const dayKey = (d: Date): string => d.toISOString().slice(0, 10);

/** The map's shape for the timeline project (docs/porting/maps/3.1.md, "Performance"). */
export const TIMELINE_RATIOS = {
    /** Share of items that are sub-items, and the deepest a sub-item sits. */
    subItems: 0.25,
    maxDepth: 3,
    /** The longest chain of BLOCKS edges, in items. */
    maxChain: 40,
    /** BLOCKS edges per item. */
    edgesPerItem: 1,
    /** Share of items with a date, and of those with a due date only. */
    dated: 0.85,
    dueOnly: 0.2,
} as const;

/**
 * The sibling's shape when the shape has a timeline project: that project
 * first, then the shape's projects with as many items taken from the last
 * ones, so the workspace keeps its size.
 */
export function siblingShape(shape: Shape): Shape {
    const size = shape.timeline;
    if (!size) return shape;
    const rest = [...shape.projects];
    let take = size;
    while (take > 0 && rest.length > 0) {
        const last = rest.pop()!;
        if (last > take) rest.push(last - take);
        take -= Math.min(last, take);
    }
    if (take > 0) throw new Error(`seed-scale: the ${shape.name} shape is smaller than its timeline project`);
    return { ...shape, projects: [size, ...rest] };
}

/**
 * The timeline project's plans: the measured workspace's item plans for
 * titles, types, people, labels and fields, then the map's structure.
 */
export function planTimelineProject(rng: Rng, ctx: PlanContext): ItemPlan[] {
    const base = planProject(rng, ctx);
    const n = base.length;
    const anchor = ctx.anchor.getTime();
    // ── Sub-items to depth 3 ──────────────────────────────────────────
    const parent: Array<number | null> = [];
    const depth: number[] = [];
    for (let i = 0; i < n; i++) {
        let p: number | null = null;
        if (i > 0 && rng.chance(TIMELINE_RATIOS.subItems)) {
            const candidate = rng.int(Math.max(0, i - 50), i - 1);
            if (depth[candidate]! < TIMELINE_RATIOS.maxDepth) p = candidate;
        }
        parent.push(p);
        depth.push(p === null ? 0 : depth[p]! + 1);
    }
    const isParent = new Set(parent.filter((p): p is number => p !== null));
    const leaves = base.map((_, i) => i).filter((i) => !isParent.has(i));

    // ── Chains of leaves, and a level for each ────────────────────────
    const level = new Map<number, number>();
    const chainOf = new Map<number, number>();
    const chains: number[][] = [];
    for (let at = 0; at < leaves.length; ) {
        const len = Math.min(rng.int(1, TIMELINE_RATIOS.maxChain), leaves.length - at);
        const chain = leaves.slice(at, at + len);
        chain.forEach((leaf, k) => {
            level.set(leaf, k);
            chainOf.set(leaf, chains.length);
        });
        chains.push(chain);
        at += len;
    }
    const blocks = new Map<number, number[]>(base.map((_, i) => [i, []]));
    let edges = 0;
    for (const chain of chains) {
        for (let k = 1; k < chain.length; k++) {
            blocks.get(chain[k - 1]!)!.push(chain[k]!);
            edges++;
        }
    }
    // Cross edges: a leaf to a nearby chain's leaf at a higher level (every edge climbs, so no cycle).
    const target = Math.round(n * TIMELINE_RATIOS.edgesPerItem);
    for (let tries = 0; edges < target && tries < target * 20; tries++) {
        const pos = rng.int(0, leaves.length - 1);
        const u = leaves[pos]!;
        const lu = level.get(u)!;
        if (lu >= TIMELINE_RATIOS.maxChain - 1) continue;
        const near = rng.int(Math.max(0, pos - 200), Math.min(leaves.length - 1, pos + 200));
        const v = leaves[near]!;
        if (chainOf.get(v) === chainOf.get(u) || level.get(v)! <= lu || blocks.get(u)!.includes(v)) continue;
        blocks.get(u)!.push(v);
        edges++;
    }

    // ── Dates along each chain, and the states they imply ─────────────
    const start = new Array<number | null>(n).fill(null);
    const due = new Array<number | null>(n).fill(null);
    for (const chain of chains) {
        let day = anchor + rng.int(-200, 0) * DAY_MS;
        for (const leaf of chain) {
            const length = rng.int(1, 8);
            if (rng.chance(TIMELINE_RATIOS.dated)) {
                due[leaf] = day + length * DAY_MS;
                start[leaf] = rng.chance(TIMELINE_RATIOS.dueOnly) ? null : day;
            }
            day += (length + rng.int(1, 2)) * DAY_MS;
        }
    }
    // A summary's own dates span its dated sub-items' (the engine draws it from them anyway, decision 186).
    const kidsOf = new Map<number, number[]>();
    parent.forEach((p, k) => {
        if (p !== null) kidsOf.set(p, [...(kidsOf.get(p) ?? []), k]);
    });
    for (let i = n - 1; i >= 0; i--) {
        if (!isParent.has(i)) continue;
        const kids = (kidsOf.get(i) ?? []).filter((k) => due[k] !== null);
        if (kids.length === 0) continue;
        start[i] = Math.min(...kids.map((k) => start[k] ?? due[k]!));
        due[i] = Math.max(...kids.map((k) => due[k]!));
    }

    return base.map((plan, i): ItemPlan => {
        const s = start[i];
        const d = due[i];
        let state: StateName;
        if (rng.chance(0.03)) state = 'Cancelled';
        else if (d !== null && d < anchor - 2 * DAY_MS) state = rng.chance(0.85) ? 'Done' : 'In progress';
        else if ((s ?? d) !== null && (s ?? d)! <= anchor) state = 'In progress';
        else state = rng.chance(0.5) ? 'Todo' : 'Backlog';
        const begun = s ?? d;
        // Created the day before it was planned to start (so its actual start lands near it), always before the run day.
        const createdAt = new Date(Math.min(begun === null ? plan.createdAt.getTime() : begun - DAY_MS, anchor - DAY_MS));
        const finishedAt = state === 'Done' || state === 'Cancelled' ? Math.min((d ?? anchor) + rng.int(0, 2) * DAY_MS, anchor - 1) : plan.updatedAt.getTime();
        const updatedAt = new Date(Math.max(createdAt.getTime() + 1, Math.min(finishedAt, anchor - 1)));
        // Half the items in a cycle, as the generic plan has them: a closed item in an ended cycle, an open one in the current or a coming one.
        const closed = state === 'Done' || state === 'Cancelled';
        let cycle: number | null = null;
        if (ctx.cycles > 0 && rng.chance(RATIOS.inCycle)) {
            if (closed && ctx.pastCycles > 0) cycle = rng.int(0, ctx.pastCycles - 1);
            else if (!closed && ctx.cycles > ctx.pastCycles) cycle = rng.int(ctx.pastCycles, Math.min(ctx.cycles - 1, ctx.pastCycles + 3));
        }
        return {
            ...plan,
            state,
            parent: parent[i]!,
            startDate: s === null ? null : dayKey(new Date(s)),
            dueDate: d === null ? null : dayKey(new Date(d)),
            createdAt,
            updatedAt,
            cycle,
            waitingOn: state === 'Done' || state === 'Cancelled' ? null : plan.waitingOn,
            blocks: blocks.get(i)!,
            deletedAt: null,
        };
    });
}

/** The items on the longest path of a DAG given by its edges (Kahn's sort; throws on a cycle). */
export function longestChain(edges: ReadonlyArray<{ fromId: string; toId: string }>): number {
    const succ = new Map<string, string[]>();
    const indegree = new Map<string, number>();
    for (const e of edges) {
        succ.set(e.fromId, [...(succ.get(e.fromId) ?? []), e.toId]);
        indegree.set(e.toId, (indegree.get(e.toId) ?? 0) + 1);
        if (!indegree.has(e.fromId)) indegree.set(e.fromId, 0);
    }
    const length = new Map<string, number>();
    const ready = [...indegree].filter(([, d]) => d === 0).map(([id]) => id);
    let seen = 0;
    let best = 0;
    while (ready.length) {
        const id = ready.pop()!;
        seen++;
        const l = length.get(id) ?? 1;
        best = Math.max(best, l);
        for (const t of succ.get(id) ?? []) {
            length.set(t, Math.max(length.get(t) ?? 1, l + 1));
            indegree.set(t, indegree.get(t)! - 1);
            if (indegree.get(t) === 0) ready.push(t);
        }
    }
    if (seen < indegree.size) throw new Error('seed-scale: the timeline project\'s BLOCKS edges form a cycle');
    return best;
}

