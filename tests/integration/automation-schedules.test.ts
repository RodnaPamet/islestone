/**
 * Schedules, webhooks and review steps (sub-phase 5.1d; docs/porting/maps/5.1.md,
 * "Date triggers", "Recurring rules", "Add review step" and "Call webhook";
 * owner decisions 620, 625 as amended by 659, 627, 632 and 633;
 * ISOLATION_TESTED: AutomationReviewStepAddition).
 *
 *   - a date or recurring trigger needs its schedule and no other trigger takes
 *     one; a cycle's start is heard by workspace rules only; at most 50
 *     recurring rules are On; "Call webhook" names a live webhook of the
 *     rule's scope and asks `integrations.manage` of the saver;
 *   - the daily date sweep fires a rule once for each item due, milestone due
 *     and cycle starting on its day (with yesterday as a catch-up), never for
 *     a closed item, and a second sweep fires nothing again;
 *   - the recurring sweep fires a due rule once for the latest missed time
 *     within 24 hours, moves `nextFireAt` on, and a second sweep fires
 *     nothing;
 *   - "Call webhook" queues one delivery on 5.2c's engine, cause AUTOMATION,
 *     with the execution's id; an Off webhook fails the execution by name;
 *   - "Add review step" appends to the item's steps as the automation, at most
 *     once per rule and round, and skips a closed item;
 *   - workspace B neither reads nor plants A's review-step additions.
 */
import type { PrismaClient } from '@prisma/client';

const mockJobs: Array<{ name: string; data: unknown }> = [];
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: async (name: string, data: unknown) => {
        mockJobs.push({ name, data });
        return { id: `job-${mockJobs.length}` };
    },
    getQueue: () => ({ getJob: async () => null }),
}));

import { getAutomationBus } from '@/app-layer/automation';
import { toDispatchPayload } from '@/app-layer/automation/bus-bootstrap';
import type { AutomationDomainEvent } from '@/app-layer/automation/event-contracts';
import { dispatchAutomationEvent, dispatchChainedRule } from '@/app-layer/automation/engine';
import { processAutomationRecurringSweep, processAutomationScheduleSweep } from '@/app-layer/jobs/automation-schedules';
import type { AutomationEventDispatchPayload, AutomationRuleChainDispatchPayload } from '@/app-layer/jobs/types';
import { dayKeyInTz } from '@/app-layer/notifications/work-item-due';
import { AutomationReviewStepAdditionRepository } from '@/app-layer/repositories/AutomationExecutionRepository';
import type { RequestContext } from '@/app-layer/types';
import { archiveAutomationRule, createAutomationRule, getAutomationRule, updateAutomationRule } from '@/app-layer/usecases/automation-rule';
import { createCycle } from '@/app-layer/usecases/cycle';
import { createLabel } from '@/app-layer/usecases/label';
import { createMilestone } from '@/app-layer/usecases/milestone';
import { getWorkItemReview } from '@/app-layer/usecases/review';
import { createWebhook, updateWebhook } from '@/app-layer/usecases/webhook';
import { createWorkItem, setWorkItemState } from '@/app-layer/usecases/work-item';
import { addWorkItemLabels, removeWorkItemLabel } from '@/app-layer/usecases/work-item-collab';
import { notificationsTz } from '@/app-layer/usecases/work-item-shared';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { getPermissionsForRole } from '@/lib/permissions';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { createWorkItemWorkspace, type WorkItemWorkspace } from '../helpers/work-item-workspace';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `sched${Date.now().toString(36)}`;
const HOOK_URL = 'https://hooks.example.com/islestone';
const DAY_MS = 86_400_000;

const events: AutomationDomainEvent[] = [];

/** Run every event and dispatch the sweeps and writes left behind, as the worker would. */
async function drain(at?: Date, max = 300): Promise<number> {
    const now = at ? () => at : undefined;
    let steps = 0;
    for (;;) {
        const job = mockJobs.findIndex((j) => j.name === 'automation-event-dispatch' || j.name === 'automation-rule-chain-dispatch');
        if (events.length === 0 && job < 0) return steps;
        if (++steps > max) throw new Error('the automations did not settle');
        if (events.length > 0) {
            await dispatchAutomationEvent(toDispatchPayload(events.shift()!), now);
            continue;
        }
        const [next] = mockJobs.splice(job, 1);
        if (next!.name === 'automation-rule-chain-dispatch') await dispatchChainedRule(next!.data as AutomationRuleChainDispatchPayload, now);
        else await dispatchAutomationEvent(next!.data as AutomationEventDispatchPayload, now);
    }
}

function dayKey(offsetDays: number, from = new Date()): string {
    return dayKeyInTz(new Date(from.getTime() + offsetDays * DAY_MS), notificationsTz());
}

describeFn('automations: schedules, webhooks and review steps (5.1d)', () => {
    let prisma: PrismaClient;
    let ws: WorkItemWorkspace;

    async function executionsOf(ruleId: string) {
        return prisma.automationExecution.findMany({ where: { tenantId: ws.tenantId, ruleId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    }

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        ws = await createWorkItemWorkspace(prisma, TAG);
        getAutomationBus().setDispatcher((e) => {
            events.push(e);
        });
    });

    beforeEach(async () => {
        events.length = 0;
        mockJobs.length = 0;
        await prisma.automationRule.updateMany({ where: { tenantId: ws.tenantId, deletedAt: null }, data: { status: 'ARCHIVED', deletedAt: new Date(), nextFireAt: null } });
    });

    afterAll(async () => {
        getAutomationBus().reset();
        await resetDatabase(prisma);
    });

    it('a schedule goes with its trigger alone; a cycle’s start is a workspace rule’s; at most 50 recurring rules are On', async () => {
        const notify = { words: 'Due {key}', userIds: [ws.memberUserId] };
        await expect(createAutomationRule(ws.owner, { name: 'x', triggerEvent: 'WORK_ITEM_DUE', actionType: 'NOTIFY', actionConfig: notify })).rejects.toMatchObject({
            status: 400,
            details: { reason: 'SCHEDULE_REQUIRED' },
        });
        await expect(
            createAutomationRule(ws.owner, { name: 'x', triggerEvent: 'WORK_ITEM_CREATED', scheduleConfig: { kind: 'DATE', offsetDays: 0 }, actionType: 'NOTIFY', actionConfig: notify }),
        ).rejects.toMatchObject({ status: 400, details: { reason: 'SCHEDULE_NOT_ALLOWED' } });
        await expect(
            createAutomationRule(ws.owner, { name: 'x', triggerEvent: 'WORK_ITEM_DUE', scheduleConfig: { kind: 'RECURRING', frequency: 'DAILY', time: '09:00' }, actionType: 'NOTIFY', actionConfig: notify }),
        ).rejects.toMatchObject({ status: 400 });
        await expect(
            createAutomationRule(ws.owner, {
                name: 'x',
                projectId: ws.projectId,
                triggerEvent: 'CYCLE_STARTED',
                scheduleConfig: { kind: 'DATE', offsetDays: 0 },
                actionType: 'NOTIFY',
                actionConfig: { words: 'x', userIds: [ws.memberUserId] },
            }),
        ).rejects.toMatchObject({ status: 400, details: { reason: 'TRIGGER_WORKSPACE_ONLY' } });

        // A recurring rule stores its next time; a date rule none.
        const recurring = await createAutomationRule(ws.owner, {
            name: 'Every morning',
            triggerEvent: 'RULE_SCHEDULE_FIRED',
            scheduleConfig: { kind: 'RECURRING', frequency: 'DAILY', time: '09:00' },
            actionType: 'NOTIFY',
            actionConfig: notify,
            status: 'ENABLED',
        });
        expect(recurring.scheduleConfig).toEqual({ kind: 'RECURRING', frequency: 'DAILY', time: '09:00' });
        expect(new Date(recurring.nextFireAt!).getTime()).toBeGreaterThan(Date.now());
        // An item action has no item on a recurring rule.
        await expect(
            createAutomationRule(ws.owner, {
                name: 'x',
                triggerEvent: 'RULE_SCHEDULE_FIRED',
                scheduleConfig: { kind: 'RECURRING', frequency: 'DAILY', time: '09:00' },
                actionType: 'ADD_COMMENT',
                actionConfig: { body: 'x' },
            }),
        ).rejects.toMatchObject({ status: 400, details: { reason: 'ACTION_NEEDS_ITEM' } });
        // Turned off, it has no next time; on again, it has one.
        const off = await updateAutomationRule(ws.owner, recurring.id, { status: 'DISABLED' }, recurring.version);
        expect(off.nextFireAt).toBeNull();
        const on = await updateAutomationRule(ws.owner, recurring.id, { status: 'ENABLED' }, off.version);
        expect(on.nextFireAt).not.toBeNull();

        // Forty-nine more On, planted directly: the fifty-first is refused, and so is turning a fifty-first on.
        const actionConfigJson = (await prisma.automationRule.findUniqueOrThrow({ where: { id: recurring.id } })).actionConfigJson;
        await prisma.automationRule.createMany({
            data: Array.from({ length: 49 }, (_, i) => ({
                tenantId: ws.tenantId,
                name: `Planted ${i}`,
                triggerEvent: 'RULE_SCHEDULE_FIRED',
                scheduleConfigJson: { kind: 'RECURRING', frequency: 'DAILY', time: '09:00' },
                actionType: 'NOTIFY' as const,
                actionConfigJson,
                status: 'ENABLED' as const,
                createdByUserId: ws.owner.userId,
                updatedByUserId: ws.owner.userId,
            })),
        });
        const recurringInput = {
            name: 'One too many',
            triggerEvent: 'RULE_SCHEDULE_FIRED',
            scheduleConfig: { kind: 'RECURRING' as const, frequency: 'WEEKLY' as const, time: '10:15', weekdays: [1] },
            actionType: 'NOTIFY' as const,
            actionConfig: notify,
        };
        await expect(createAutomationRule(ws.owner, { ...recurringInput, status: 'ENABLED' })).rejects.toMatchObject({ status: 409, details: { reason: 'RECURRING_LIMIT', limit: 50 } });
        const spare = await createAutomationRule(ws.owner, { ...recurringInput, status: 'DISABLED' });
        await expect(updateAutomationRule(ws.owner, spare.id, { status: 'ENABLED' }, spare.version)).rejects.toMatchObject({ status: 409, details: { reason: 'RECURRING_LIMIT' } });
        // Archiving one makes room.
        await archiveAutomationRule(ws.owner, recurring.id, on.version);
        expect((await updateAutomationRule(ws.owner, spare.id, { status: 'ENABLED' }, spare.version)).status).toBe('ENABLED');
    });

    it('"Call webhook" names a live webhook of the rule’s scope, and its saver holds integrations.manage', async () => {
        const { webhook } = await createWebhook(ws.owner, { name: `${TAG} hook`, url: HOOK_URL, eventNames: ['WORK_ITEM_CREATED'], projectId: ws.projectId });
        const base = { name: 'Call out', triggerEvent: 'WORK_ITEM_CREATED', actionType: 'WEBHOOK' as const };
        await expect(createAutomationRule(ws.owner, { ...base, actionConfig: { webhookId: 'nope' } })).rejects.toMatchObject({ status: 404 });
        // A workspace rule may not call one project's webhook.
        await expect(createAutomationRule(ws.owner, { ...base, actionConfig: { webhookId: webhook.id } })).rejects.toMatchObject({ status: 400, details: { reason: 'OUT_OF_SCOPE' } });
        const permissions = getPermissionsForRole('ADMIN');
        const noIntegrations: RequestContext = { ...ws.owner, appPermissions: { ...permissions, integrations: { ...permissions.integrations, manage: false } } };
        await expect(createAutomationRule(noIntegrations, { ...base, projectId: ws.projectId, actionConfig: { webhookId: webhook.id } })).rejects.toMatchObject({
            status: 400,
            details: { reason: 'ACTION_KEY_MISSING', keys: ['integrations.manage'] },
        });
        const denied = await prisma.auditLog.findFirstOrThrow({ where: { tenantId: ws.tenantId, action: 'AUTHZ_DENIED', entity: 'AutomationRule' }, orderBy: { createdAt: 'desc' } });
        expect(denied.metadataJson).toMatchObject({ keys: ['integrations.manage'] });
        const rule = await createAutomationRule(ws.owner, { ...base, projectId: ws.projectId, actionConfig: { webhookId: webhook.id } });
        expect(rule).toMatchObject({ actionType: 'WEBHOOK', actionConfig: { webhookId: webhook.id } });
    });

    it('the date sweep fires each due item, milestone and starting cycle once, with yesterday as its catch-up', async () => {
        const now = new Date();
        const today = dayKey(0, now);
        const dueRule = await createAutomationRule(ws.owner, {
            name: 'Due today',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_DUE',
            scheduleConfig: { kind: 'DATE', offsetDays: 0 },
            actionType: 'NOTIFY',
            actionConfig: { words: '{key} is due', userIds: [ws.memberUserId] },
            status: 'ENABLED',
        });
        const twoBefore = await createAutomationRule(ws.owner, {
            name: 'Two days before',
            triggerEvent: 'WORK_ITEM_DUE',
            scheduleConfig: { kind: 'DATE', offsetDays: -2 },
            actionType: 'ADD_COMMENT',
            actionConfig: { body: 'Due in two days.' },
            status: 'ENABLED',
        });
        const dueToday = await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Due today', dueDate: today });
        const dueYesterday = await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Due yesterday', dueDate: dayKey(-1, now) });
        const dueAhead = await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Due in two days', dueDate: dayKey(2, now) });
        const closed = await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Closed', dueDate: today });
        await setWorkItemState(ws.owner, closed.id, { stateId: ws.states['Done']!.id });
        await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Due later', dueDate: dayKey(10, now) });

        const milestone = await createMilestone(ws.owner, ws.projectId, { name: `${TAG} launch`, dueDate: today });
        const milestoneRule = await createAutomationRule(ws.owner, {
            name: 'Milestone today',
            projectId: ws.projectId,
            triggerEvent: 'MILESTONE_DUE',
            scheduleConfig: { kind: 'DATE', offsetDays: 0 },
            actionType: 'NOTIFY',
            actionConfig: { words: 'A milestone is due', userIds: [ws.memberUserId] },
            status: 'ENABLED',
        });
        const cycle = await createCycle(ws.owner, { teamId: ws.teamId, name: `${TAG} sprint`, startsOn: today, endsOn: dayKey(13, now) });
        const cycleRule = await createAutomationRule(ws.owner, {
            name: 'Sprint starts',
            triggerEvent: 'CYCLE_STARTED',
            scheduleConfig: { kind: 'DATE', offsetDays: 0 },
            actionType: 'NOTIFY',
            actionConfig: { words: 'A sprint starts', userIds: [ws.memberUserId] },
            status: 'ENABLED',
        });
        events.length = 0;
        mockJobs.length = 0;

        const sweep = await processAutomationScheduleSweep({ tenantId: ws.tenantId, now });
        expect(sweep).toMatchObject({ tenants: 1, rules: 4, fired: 5, truncated: 0 });
        await drain();

        const dueRuns = await executionsOf(dueRule.id);
        expect(dueRuns.map((r) => r.entityId).sort()).toEqual([dueToday.id, dueYesterday.id].sort());
        expect(dueRuns.every((r) => r.status === 'SUCCEEDED' && r.triggeredBy === 'SCHEDULE' && r.triggerEvent === 'WORK_ITEM_DUE')).toBe(true);
        expect(dueRuns.find((r) => r.entityId === dueToday.id)!.idempotencyKey).toBe(`${dueRule.id}:${dueToday.id}:${today}`);
        const ahead = await executionsOf(twoBefore.id);
        expect(ahead.map((r) => [r.entityId, r.status])).toEqual([[dueAhead.id, 'SUCCEEDED']]);
        const comment = await prisma.comment.findFirstOrThrow({ where: { tenantId: ws.tenantId, workItemId: dueAhead.id } });
        expect(comment.authorUserId).toBe(`sys_${ws.tenantId}`);
        expect((await executionsOf(milestoneRule.id)).map((r) => [r.entityId, r.status])).toEqual([[milestone.id, 'SUCCEEDED']]);
        expect((await executionsOf(cycleRule.id)).map((r) => [r.entityId, r.status])).toEqual([[cycle.id, 'SUCCEEDED']]);

        // A second sweep the same day fires each rule for nothing it has not fired already.
        await processAutomationScheduleSweep({ tenantId: ws.tenantId, now });
        await drain();
        expect(await executionsOf(dueRule.id)).toHaveLength(2);
        expect(await executionsOf(twoBefore.id)).toHaveLength(1);
        expect(await executionsOf(milestoneRule.id)).toHaveLength(1);
        expect(await executionsOf(cycleRule.id)).toHaveLength(1);
    });

    it('the recurring sweep fires the latest missed time once and moves on', async () => {
        const rule = await createAutomationRule(ws.owner, {
            name: 'Weekly reminder',
            triggerEvent: 'RULE_SCHEDULE_FIRED',
            scheduleConfig: { kind: 'RECURRING', frequency: 'DAILY', time: '09:30' },
            actionType: 'NOTIFY',
            actionConfig: { words: 'Check the board', userIds: [ws.memberUserId] },
            status: 'ENABLED',
        });
        const first = new Date(rule.nextFireAt!);
        const noticesBefore = await prisma.notification.count({ where: { tenantId: ws.tenantId, userId: ws.memberUserId, type: 'AUTOMATION_NOTICE' } });
        // Not yet due: nothing.
        expect(await processAutomationRecurringSweep({ tenantId: ws.tenantId, now: new Date(first.getTime() - 60_000) })).toMatchObject({ fired: 0 });

        const at = new Date(first.getTime() + 60_000);
        expect(await processAutomationRecurringSweep({ tenantId: ws.tenantId, now: at })).toMatchObject({ tenants: 1, fired: 1 });
        await drain(at);
        const runs = await executionsOf(rule.id);
        expect(runs.map((r) => [r.status, r.triggeredBy, r.triggerEvent, r.entityId])).toEqual([['SUCCEEDED', 'RECURRING', 'RULE_SCHEDULE_FIRED', rule.id]]);
        expect(runs[0]!.idempotencyKey).toBe(`${rule.id}:${rule.id}:${first.toISOString()}`);
        const moved = await getAutomationRule(ws.owner, rule.id);
        expect(new Date(moved.nextFireAt!).getTime()).toBe(first.getTime() + DAY_MS);
        expect(await prisma.notification.count({ where: { tenantId: ws.tenantId, userId: ws.memberUserId, type: 'AUTOMATION_NOTICE' } })).toBe(noticesBefore + 1);

        // The same moment again fires nothing.
        expect(await processAutomationRecurringSweep({ tenantId: ws.tenantId, now: at })).toMatchObject({ fired: 0 });
        // Three days later, only the latest missed time within 24 hours fires.
        const later = new Date(first.getTime() + 3 * DAY_MS + 60_000);
        expect(await processAutomationRecurringSweep({ tenantId: ws.tenantId, now: later })).toMatchObject({ fired: 1 });
        await drain(later);
        const after = await executionsOf(rule.id);
        expect(after).toHaveLength(2);
        expect(after[1]!.idempotencyKey).toBe(`${rule.id}:${rule.id}:${new Date(first.getTime() + 3 * DAY_MS).toISOString()}`);
        expect(new Date((await getAutomationRule(ws.owner, rule.id)).nextFireAt!).getTime()).toBe(first.getTime() + 4 * DAY_MS);
    });

    it('"Call webhook" queues one delivery as the automation, and an Off webhook fails the execution by name', async () => {
        const { webhook } = await createWebhook(ws.owner, { name: `${TAG} outbound`, url: HOOK_URL, eventNames: ['WORK_ITEM_CREATED'], projectId: null });
        const rule = await createAutomationRule(ws.owner, {
            name: 'Tell the outside',
            triggerEvent: 'RULE_SCHEDULE_FIRED',
            scheduleConfig: { kind: 'RECURRING', frequency: 'DAILY', time: '06:00' },
            actionType: 'WEBHOOK',
            actionConfig: { webhookId: webhook.id },
            status: 'ENABLED',
        });
        const at = new Date(new Date(rule.nextFireAt!).getTime() + 60_000);
        await processAutomationRecurringSweep({ tenantId: ws.tenantId, now: at });
        await drain(at);
        const [run] = await executionsOf(rule.id);
        expect(run!.status).toBe('SUCCEEDED');
        const deliveryId = (run!.outcomeJson as { deliveryId: string }).deliveryId;
        const delivery = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: deliveryId } });
        expect(delivery).toMatchObject({ tenantId: ws.tenantId, webhookId: webhook.id, cause: 'AUTOMATION', executionId: run!.id });
        expect(await prisma.webhookDelivery.count({ where: { tenantId: ws.tenantId, webhookId: webhook.id } })).toBe(1);
        expect(mockJobs.some((j) => j.name === 'webhook-delivery')).toBe(true);

        const current = await prisma.webhook.findUniqueOrThrow({ where: { id: webhook.id } });
        await updateWebhook(ws.owner, webhook.id, { status: 'DISABLED' }, current.version);
        const next = new Date(new Date((await getAutomationRule(ws.owner, rule.id)).nextFireAt!).getTime() + 60_000);
        await processAutomationRecurringSweep({ tenantId: ws.tenantId, now: next });
        await drain(next);
        const runs = await executionsOf(rule.id);
        expect(runs.map((r) => [r.status, r.failureReason])).toEqual([
            ['SUCCEEDED', null],
            ['FAILED', 'WEBHOOK_OFF'],
        ]);
        expect(await prisma.webhookDelivery.count({ where: { tenantId: ws.tenantId, webhookId: webhook.id } })).toBe(1);
    });

    it('"Add review step" appends once per rule and round, as the automation, and skips a closed item', async () => {
        const label = await createLabel(ws.owner, { name: `${TAG} review` });
        const rule = await createAutomationRule(ws.owner, {
            name: 'Needs a second pair of eyes',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_LABELS_CHANGED',
            triggerFilter: { logic: 'AND', conditions: [{ field: 'added', operator: 'contains', value: label.id }] },
            actionType: 'ADD_REVIEW_STEP',
            actionConfig: { name: 'Security <b>review</b>', mode: 'ALL', dueInWorkingDays: 3, memberIds: [ws.memberUserId] },
            status: 'ENABLED',
        });
        const target = await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Reviewed by a rule' });
        events.length = 0;
        await addWorkItemLabels(ws.owner, target.id, [label.id]);
        await drain();
        await removeWorkItemLabel(ws.owner, target.id, label.id);
        await addWorkItemLabels(ws.owner, target.id, [label.id]);
        await drain();

        const runs = await executionsOf(rule.id);
        expect(runs.map((r) => [r.status, r.failureReason])).toEqual([
            ['SUCCEEDED', null],
            ['SKIPPED', 'STEP_ALREADY_ADDED'],
        ]);
        const review = await getWorkItemReview(ws.owner, target.id);
        const steps = review.rounds.flatMap((round) => round.steps);
        expect(steps.map((s) => s.name)).toEqual(['Security review']);
        expect(await prisma.automationReviewStepAddition.count({ where: { tenantId: ws.tenantId, ruleId: rule.id } })).toBe(1);
        const audit = await prisma.auditLog.findFirstOrThrow({ where: { tenantId: ws.tenantId, entityId: target.id, action: 'WORK_ITEM_REVIEW_STEPS_CHANGED' } });
        expect(audit.userId).toBe(`sys_${ws.tenantId}`);
        expect(audit.detailsJson).toMatchObject({ via: 'automation', ruleId: rule.id, appended: true });

        const shut = await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Closed before' });
        await setWorkItemState(ws.owner, shut.id, { stateId: ws.states['Done']!.id });
        events.length = 0;
        await addWorkItemLabels(ws.owner, shut.id, [label.id]);
        await drain();
        expect((await executionsOf(rule.id)).filter((r) => r.entityId === shut.id).map((r) => [r.status, r.failureReason])).toEqual([['SKIPPED', 'ITEM_CLOSED']]);
    });

    describe('two workspaces', () => {
        it('B neither reads nor plants A’s review-step additions', async () => {
            const b = await createWorkItemWorkspace(prisma, `${TAG}b`);
            const addition = await prisma.automationReviewStepAddition.findFirstOrThrow({ where: { tenantId: ws.tenantId } });
            const tenantId = ws.tenantId;
            await runInTenantContext(b.owner, async (db) => {
                expect(await db.automationReviewStepAddition.findMany({ where: { tenantId } })).toEqual([]);
                expect(await AutomationReviewStepAdditionRepository.exists(db, tenantId, addition.ruleId, addition.roundId)).toBe(false);
            });
            await expect(
                runInTenantContext(b.owner, (db) => AutomationReviewStepAdditionRepository.record(db, tenantId, addition.ruleId, `${addition.roundId}x`, addition.workItemId)),
            ).rejects.toThrow();
            // The table is written once and never changed or deleted by the app.
            await expect(runInTenantContext(ws.owner, (db) => db.automationReviewStepAddition.deleteMany({ where: { tenantId } }))).rejects.toThrow();
            expect(await prisma.automationReviewStepAddition.count({ where: { tenantId } })).toBe(1);
            // A's own context reads its row.
            await runInTenantContext(ws.owner, async (db) => {
                expect(await AutomationReviewStepAdditionRepository.exists(db, tenantId, addition.ruleId, addition.roundId)).toBe(true);
            });
        });
    });
});
