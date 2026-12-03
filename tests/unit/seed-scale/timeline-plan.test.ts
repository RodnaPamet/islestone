/**
 * The timeline project's plan (Hardening H3, `scripts/seed-scale/
 * timeline-plan.ts`; docs/porting/maps/3.1.md, "Performance"): the map's
 * shape, held on the plan before any row is written. The seed's own
 * verification (`timeline.ts`) checks the written rows and that the timeline
 * read schedules them.
 */
import { computeSchedule } from '@/app-layer/domain/schedule/engine';
import { toEpochDay } from '@/app-layer/domain/schedule/calendar';
import type { ScheduleInput } from '@/app-layer/domain/schedule/types';

import { isClosedState, type PlanContext } from '../../../scripts/seed-scale/plan';
import { stream } from '../../../scripts/seed-scale/random';
import { SHAPES, shapeItemCount } from '../../../scripts/seed-scale/shapes';
import { longestChain, planTimelineProject, siblingShape, TIMELINE_RATIOS } from '../../../scripts/seed-scale/timeline-plan';

const ctx: PlanContext = {
    size: 5_000,
    anchor: new Date(Date.UTC(2026, 10, 27)),
    assignable: 8,
    members: 8,
    writers: 8,
    labels: 12,
    pastCycles: 13,
    cycles: 26,
    milestones: 3,
};

describe('the sibling\'s timeline project', () => {
    it('is 5,000 items in both measured shapes, first in the sibling, taken from its last projects so the sibling keeps its size', () => {
        expect(SHAPES['10k'].timeline).toBe(5_000);
        expect(SHAPES['100k'].timeline).toBe(5_000);
        expect(siblingShape(SHAPES['10k']).projects).toEqual([5_000, 1_000, 1_000, 1_000, 1_000, 1_000]);
        expect(siblingShape(SHAPES['100k']).projects).toEqual([5_000, ...new Array(10).fill(4_211), ...new Array(9).fill(4_210), 15_000]);
        expect(siblingShape(SHAPES.mini).projects).toEqual([300, 200]);
        for (const shape of Object.values(SHAPES)) {
            expect(shapeItemCount(siblingShape(shape))).toBe(shapeItemCount(shape));
            expect({ ...siblingShape(shape), projects: [] }).toEqual({ ...shape, projects: [] });
        }
        expect(() => siblingShape({ name: 'x', teams: 1, members: 2, projects: [10], timeline: 20 })).toThrow(/smaller/);
    });
});

describe('planTimelineProject (the map\'s shape)', () => {
    const plans = planTimelineProject(stream('s', 'perf-10k-sibling:items:AA'), ctx);
    const parents = new Set(plans.map((p) => p.parent).filter((p): p is number => p !== null));
    const edges = plans.flatMap((p) => p.blocks.map((to) => ({ fromId: String(p.index), toId: String(to) })));

    it('is deterministic, live and whole', () => {
        expect(planTimelineProject(stream('s', 'perf-10k-sibling:items:AA'), ctx)).toEqual(plans);
        expect(plans).toHaveLength(5_000);
        expect(plans.every((p) => p.deletedAt === null)).toBe(true);
        // Half in a cycle: a closed item in an ended one, an open one in the current or a coming one.
        expect(plans.filter((p) => p.cycle !== null).length / plans.length).toBeGreaterThan(0.4);
        for (const p of plans) if (p.cycle !== null) expect(p.cycle < ctx.pastCycles).toBe(isClosedState(p.state));
        // The generic plan's comments are kept, so the sibling's other tables keep their volumes.
        expect(plans.reduce((n, p) => n + p.comments.length, 0) / plans.length).toBeGreaterThan(2);
    });

    it('nests sub-items under earlier items, to depth 3 exactly', () => {
        const depth: number[] = [];
        for (const p of plans) {
            if (p.parent !== null) expect(p.parent).toBeLessThan(p.index);
            depth.push(p.parent === null ? 0 : depth[p.parent]! + 1);
        }
        expect(Math.max(...depth)).toBe(TIMELINE_RATIOS.maxDepth);
        expect(plans.filter((p) => p.parent !== null).length / plans.length).toBeGreaterThan(0.15);
    });

    it('has about one BLOCKS edge an item, only between leaves, acyclic, the longest chain 40 items', () => {
        expect(edges.length).toBe(5_000);
        for (const p of plans) {
            if (p.blocks.length) expect(parents.has(p.index)).toBe(false);
            for (const to of p.blocks) expect(parents.has(to)).toBe(false);
            expect(new Set(p.blocks).size).toBe(p.blocks.length);
        }
        expect(longestChain(edges)).toBe(TIMELINE_RATIOS.maxChain);
        expect(() => longestChain([...edges, { fromId: edges[0]!.toId, toId: edges[0]!.fromId }])).toThrow(/cycle/);
    });

    it('dates about 85 % of items, never a start after its due date, and a closed item waits on nobody', () => {
        const dated = plans.filter((p) => p.startDate !== null || p.dueDate !== null).length;
        expect(dated / plans.length).toBeGreaterThan(0.82);
        expect(dated / plans.length).toBeLessThan(0.9);
        for (const p of plans) {
            if (p.startDate && p.dueDate) expect(p.startDate <= p.dueDate).toBe(true);
            if (isClosedState(p.state)) expect(p.waitingOn).toBeNull();
            expect(p.createdAt.getTime()).toBeLessThan(ctx.anchor.getTime());
            expect(p.updatedAt.getTime()).toBeGreaterThan(p.createdAt.getTime());
        }
        expect(new Set(plans.map((p) => p.state))).toEqual(new Set(['Done', 'Cancelled', 'In progress', 'Todo', 'Backlog']));
    });

    it('is a schedule the engine accepts (no cycle through a summary, decision 186)', () => {
        const input: ScheduleInput = {
            asOf: toEpochDay(ctx.anchor),
            calendars: [{ id: 'c', workingWeekdays: [1, 2, 3, 4, 5], holidays: [] }],
            items: plans
                .filter((p) => p.state !== 'Cancelled')
                .map((p) => ({
                    id: `i${String(p.index).padStart(4, '0')}`,
                    calendarId: 'c',
                    parentId: p.parent === null || plans[p.parent]!.state === 'Cancelled' ? null : `i${String(p.parent).padStart(4, '0')}`,
                    plannedStart: p.startDate ? toEpochDay(p.startDate) : null,
                    plannedFinish: p.dueDate ? toEpochDay(p.dueDate) : null,
                    status: p.state === 'Done' ? ('done' as const) : p.state === 'In progress' ? ('started' as const) : ('open' as const),
                    actualStart: p.state === 'Done' || p.state === 'In progress' ? toEpochDay(p.createdAt) + 1 : null,
                    actualFinish: p.state === 'Done' ? toEpochDay(p.updatedAt) : null,
                    milestoneDue: null,
                    projectDue: null,
                })),
            edges: [],
        };
        const live = new Set(input.items.map((i) => i.id));
        input.edges = edges
            .map((e) => ({ from: `i${e.fromId.padStart(4, '0')}`, to: `i${e.toId.padStart(4, '0')}` }))
            .filter((e) => live.has(e.from) && live.has(e.to));
        const result = computeSchedule(input);
        expect(result.ok).toBe(true);
    });
});
