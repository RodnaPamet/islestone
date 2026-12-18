/**
 * The scale seeder runs on every pull request (Hardening H2a,
 * docs/performance.md): the Performance job restores a cached dump while
 * nothing it hashes changed, so this suite seeds the `mini` shape on the
 * integration database to keep the seeder from rotting against the usecases
 * it calls. The seed's own verification (counts, both audit chains, 100
 * decrypted descriptions found by their own text, the two-tenant read)
 * runs at the end of every seed and is asserted here, with the back-dated
 * record's (3.6a) rows, and the sibling's timeline project H3 added.
 */
import type { PrismaClient } from '@prisma/client';

import { PAGE_COMMENTS_MAX } from '@/app-layer/repositories/PageCommentRepository';
import { seedAutomationCounts } from '../../scripts/seed-scale/automations';
import { importExpectations } from '../../scripts/seed-scale/imports';
import { PAGE_RATIOS } from '../../scripts/seed-scale/pages';
import { canvasCount, REFERENCE_RATIOS } from '../../scripts/seed-scale/references';
import { seedScale } from '../../scripts/seed-scale/seed';
import { SHAPES, shapeItemCount } from '../../scripts/seed-scale/shapes';

import { getTestDirectDatabaseUrl, prismaTestClient, resetDatabase } from '../helpers/db';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('the scale seeder (mini shape)', () => {
    let prisma: PrismaClient;

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
    });

    afterAll(async () => {
        await resetDatabase(prisma);
        await prisma.$disconnect();
    });

    it('seeds both workspaces and verifies them; a second run keeps them', async () => {
        // Small batches, so BLOCKS edges and sub-items cross from one batch into the next.
        const first = await seedScale({ shape: SHAPES.mini, bulkUrl: getTestDirectDatabaseUrl(), batchSize: 64 });
        expect(first.seededSlugs).toEqual(['perf-mini', 'perf-mini-sibling']);
        const [a, b] = first.report.workspaces;
        for (const w of [a!, b!]) {
            expect(w.items).toBe(shapeItemCount(SHAPES.mini));
            expect(w.decryptedChecked).toBe(100);
            expect(w.searchVectors).toBe(w.describedItems + w.liveComments);
            expect(w.auditEntries).toBeGreaterThan(0);
            // Sub-phase 3.4b: time entries on about 60 % of the live items.
            expect(w.timeEntries).toBeGreaterThan(w.liveItems * 2);
            // Sub-phase 3.4d: approved weeks with their rates stamped (the seed's own checks hold the rest).
            expect(w.approvedWeeks).toBeGreaterThan(20);
            // Sub-phase 3.5b: estimates on about 60 % of the hours team's items, capacity and time off.
            expect(w.estimatedItems).toBeGreaterThan(w.items * 0.5);
            expect(w.capacityRows).toBeGreaterThan(0);
            // Issue #137: page references, page mentions and canvases with item shapes (verify.ts checks their shapes).
            expect(w.canvases).toBe(canvasCount(w.items));
            expect(w.pageItemMentions).toBeGreaterThan(w.canvases * REFERENCE_RATIOS.canvasItemShapes);
            expect(w.pageMentions).toBeGreaterThan(0);
            // Decision 525: one page carries more comments than the comments read returns.
            expect(w.busyPageComments).toBeGreaterThanOrEqual(PAGE_RATIOS.busyPageComments);
            expect(w.busyPageComments).toBeGreaterThan(PAGE_COMMENTS_MAX);
            expect(w.timeOffDates).toBeGreaterThanOrEqual(25);
            // Sub-phase 5.4d (decision 758): comment addresses on the live items and about three replies an item (verify.ts checks their shape).
            expect(w.commentAddresses).toBeGreaterThan(w.liveItems);
            expect(w.commentReplies).toBeGreaterThan(w.liveItems * 2);
            // Sub-phase 5.5a (decision 776): five imports, one stopped half way, their records, imported changes and a staged copy (verify.ts checks their shape).
            expect(w.imports).toBe(importExpectations().imports);
            expect(w.importedEntities).toBeGreaterThan(0);
            expect(w.importedChanges).toBeGreaterThan(0);
            expect(w.stagedRows).toBeGreaterThan(0);
            // Sub-phase 3.6a: a back-dated year in the record, about six rows an item.
            expect(w.transitionRows).toBeGreaterThan(w.items * 3);
            expect(w.yearCompletions).toBeGreaterThan(w.items * 0.3);
            // Sub-phase 5.1d: automation rules and their execution log.
            const automations = seedAutomationCounts(w.items);
            expect(w).toMatchObject({ automationRules: automations.rules, automationExecutions: automations.executions });
        }

        // Hardening H3: the sibling's timeline project, its shape, and the timeline read scheduling all of it as the heavy member.
        expect(first.timeline).toMatchObject({ slug: 'perf-mini-sibling', keyPrefix: 'AA', items: SHAPES.mini.timeline, timelineRows: SHAPES.mini.timeline, scheduled: true, deepestSubItem: 3 });
        expect(first.timeline!.longestChain).toBeLessThanOrEqual(40);

        const second = await seedScale({ shape: SHAPES.mini, bulkUrl: getTestDirectDatabaseUrl() });
        expect(second.seededSlugs).toEqual([]);
        expect(second.timeline?.items).toBe(SHAPES.mini.timeline);
        expect(second.report.workspaces.map((w) => w.items)).toEqual([shapeItemCount(SHAPES.mini), shapeItemCount(SHAPES.mini)]);
    }, 300_000);
});
