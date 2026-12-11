/**
 * What the Automations page reads and asks (sub-phase 5.1b;
 * docs/porting/maps/5.1.md, "The UI", and "Rules no decision names (5.1b,
 * as built)"), against a real Postgres:
 *
 *   - "Test" (the dry run) writes nothing, reads its sample execution or a
 *     named item, and says why a rule would not act; a reader of rules may
 *     test, a Viewer may not;
 *   - "Run now" runs an On rule on a named item, as the automation, recorded
 *     `MANUAL` with the person who pressed it, its trigger's filter set
 *     aside; it is refused for a rule that is off, a trigger whose item is
 *     not the event's entity, an item of another project and a reader;
 *   - the Analytics tab's figures, rates over finished executions only;
 *   - an automation's write in an item's Activity names its rule, linked only
 *     for a reader of rules;
 *   - every rule write publishes an `automationRule` change notice after the
 *     commit, and an execution's bookkeeping does not.
 *
 * No new table, so nothing joins `ISOLATION_TESTED`.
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
const mockPublished: Array<{ tenantId: string; notices: Array<{ kind: string; id?: string; projectId?: string }> }> = [];
jest.mock('@/lib/collab/notices', () => {
    const actual = jest.requireActual('@/lib/collab/notices');
    return {
        ...actual,
        publishChangeNotices: async (tenantId: string, notices: Array<{ kind: string }>) => {
            mockPublished.push({ tenantId, notices });
            return true;
        },
    };
});

import { getAutomationBus } from '@/app-layer/automation';
import { toDispatchPayload } from '@/app-layer/automation/bus-bootstrap';
import type { AutomationDomainEvent } from '@/app-layer/automation/event-contracts';
import { dispatchAutomationEvent } from '@/app-layer/automation/engine';
import type { AutomationEventDispatchPayload } from '@/app-layer/jobs/types';
import type { RequestContext } from '@/app-layer/types';
import { getAutomationAnalytics } from '@/app-layer/usecases/automation-analytics';
import { dryRunAutomationRule, runAutomationRuleNow } from '@/app-layer/usecases/automation-execution';
import { archiveAutomationRule, createAutomationRule, updateAutomationRule } from '@/app-layer/usecases/automation-rule';
import { createProject } from '@/app-layer/usecases/project';
import { createWorkItem, getWorkItemActivity } from '@/app-layer/usecases/work-item';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { createWorkItemWorkspace, type WorkItemWorkspace } from '../helpers/work-item-workspace';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `autp${Date.now().toString(36)}`;

const events: AutomationDomainEvent[] = [];

/** Run every event and dispatch job the writes left behind, as the worker would. */
async function drain(max = 100): Promise<void> {
    for (let steps = 0; ; steps += 1) {
        if (steps > max) throw new Error('the automations did not settle');
        const job = mockJobs.findIndex((j) => j.name === 'automation-event-dispatch');
        if (events.length === 0 && job < 0) return;
        if (events.length > 0) {
            await dispatchAutomationEvent(toDispatchPayload(events.shift()!));
            continue;
        }
        const [next] = mockJobs.splice(job, 1);
        await dispatchAutomationEvent(next!.data as AutomationEventDispatchPayload);
    }
}

describeFn('the Automations page (5.1b)', () => {
    let prisma: PrismaClient;
    let ws: WorkItemWorkspace;
    let viewer: RequestContext;

    async function executionsOf(ruleId: string) {
        return prisma.automationExecution.findMany({ where: { tenantId: ws.tenantId, ruleId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    }

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        ws = await createWorkItemWorkspace(prisma, TAG);
        const viewerUser = await prisma.user.create({ data: { email: `viewer-${TAG}@example.test`, name: 'Vic Viewer' } });
        await prisma.tenantMembership.create({ data: { tenantId: ws.tenantId, userId: viewerUser.id, role: 'VIEWER' } });
        viewer = makeRequestContext('VIEWER', { tenantId: ws.tenantId, userId: viewerUser.id, tenantSlug: TAG, requestId: `${TAG}-v` });
        getAutomationBus().setDispatcher((e) => {
            events.push(e);
        });
    });

    beforeEach(async () => {
        events.length = 0;
        mockJobs.length = 0;
        mockPublished.length = 0;
        await prisma.automationRule.updateMany({ where: { tenantId: ws.tenantId, deletedAt: null }, data: { status: 'ARCHIVED', deletedAt: new Date() } });
    });

    afterAll(async () => {
        getAutomationBus().reset();
        await resetDatabase(prisma);
    });

    it('tests a rule without writing anything, and says why it would not act', async () => {
        const inProgress = ws.states['In progress']!.id;
        const rule = await createAutomationRule(ws.owner, {
            name: 'Comment on started urgent items',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_STATE_CHANGED',
            triggerFilter: { logic: 'AND', conditions: [{ field: 'toStateId', operator: 'eq', value: inProgress }] },
            conditions: { priority: ['URGENT'] },
            actionType: 'ADD_COMMENT',
            actionConfig: { body: 'Started {key}' },
            status: 'ENABLED',
        });
        const urgent = await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Urgent', priority: 'URGENT' });
        const low = await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Low', priority: 'LOW' });
        const snapshot = async () => ({
            executions: await prisma.automationExecution.count({ where: { tenantId: ws.tenantId } }),
            audit: await prisma.auditLog.count({ where: { tenantId: ws.tenantId } }),
            comments: await prisma.comment.count({ where: { tenantId: ws.tenantId } }),
        });
        const before = await snapshot();

        // No execution yet: no sample for the filter; a named item is tested on the conditions.
        const none = await dryRunAutomationRule(ws.member, rule.id, {});
        expect(none).toMatchObject({ trigger: { sample: 'none', matches: null }, item: null });
        const met = await dryRunAutomationRule(ws.member, rule.id, { workItemId: urgent.id });
        expect(met).toMatchObject({ wouldAct: true, reason: null, conditions: { met: true }, item: { id: urgent.id, key: urgent.key } });
        const unmet = await dryRunAutomationRule(ws.member, rule.id, { workItemId: low.id });
        expect(unmet).toMatchObject({ wouldAct: false, reason: 'CONDITIONS_NOT_MET', conditions: { met: false } });

        expect(await snapshot()).toEqual(before);

        await updateAutomationRule(ws.owner, rule.id, { status: 'DISABLED' }, rule.version);
        const off = await snapshot();
        expect(await dryRunAutomationRule(ws.member, rule.id, { workItemId: urgent.id })).toMatchObject({ wouldAct: false, reason: 'OFF', conditions: { met: true } });
        expect(await snapshot()).toEqual(off);
        await expect(dryRunAutomationRule(viewer, rule.id, {})).rejects.toMatchObject({ status: 403 });
        await expect(dryRunAutomationRule(ws.member, rule.id, { workItemId: 'no-such-item' })).rejects.toMatchObject({ status: 404 });
    });

    it('tests the trigger filter on the newest execution', async () => {
        const inProgress = ws.states['In progress']!.id;
        const done = Object.values(ws.states).find((s) => s.category === 'DONE')!.id;
        const rule = await createAutomationRule(ws.owner, {
            name: 'Tell Max when done',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_STATE_CHANGED',
            triggerFilter: { logic: 'AND', conditions: [{ field: 'toStateId', operator: 'eq', value: done }] },
            actionType: 'NOTIFY',
            actionConfig: { words: '{key} is done', userIds: [ws.memberUserId] },
            status: 'ENABLED',
        });
        const created = await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Sampled' });
        // A run on the item makes the newest execution; its event moved nothing to Done.
        events.length = 0;
        await runAutomationRuleNow(ws.owner, rule.id, created.id);
        await drain();
        const [execution] = await executionsOf(rule.id);
        expect(execution).toBeDefined();
        const sampled = await dryRunAutomationRule(ws.member, rule.id, {});
        expect(sampled.trigger).toMatchObject({ sample: 'execution', executionId: execution!.id, matches: false });
        expect(sampled).toMatchObject({ wouldAct: false, reason: 'FILTER_NOT_MATCHED' });
        expect(inProgress).not.toBe(done);
    });

    it('runs a rule now on an item, as the automation, recorded MANUAL with the person who pressed it', async () => {
        const done = Object.values(ws.states).find((s) => s.category === 'DONE')!.id;
        const rule = await createAutomationRule(ws.owner, {
            name: 'Comment when done',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_STATE_CHANGED',
            triggerFilter: { logic: 'AND', conditions: [{ field: 'toStateId', operator: 'eq', value: done }] },
            actionType: 'ADD_COMMENT',
            actionConfig: { body: 'Checked {key}' },
            status: 'ENABLED',
        });
        const created = await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Run on me' });
        events.length = 0;

        await expect(runAutomationRuleNow(ws.member, rule.id, created.id)).rejects.toMatchObject({ status: 403 });
        expect(await runAutomationRuleNow(ws.owner, rule.id, created.id)).toEqual({ queued: true });
        const job = mockJobs.find((j) => j.name === 'automation-event-dispatch')!;
        expect(job.data).toMatchObject({ runNow: true, targetRuleId: rule.id, triggeredBy: 'MANUAL', triggeredByUserId: ws.owner.userId });
        await drain();

        // The filter (moved to Done) is set aside: the person chose the rule and the item.
        const [execution] = await executionsOf(rule.id);
        expect(execution).toMatchObject({ status: 'SUCCEEDED', triggeredBy: 'MANUAL', triggeredByUserId: ws.owner.userId, entityId: created.id });
        const comment = await prisma.comment.findFirstOrThrow({ where: { tenantId: ws.tenantId, workItemId: created.id } });
        expect(comment.authorUserId).toBe(`sys_${ws.tenantId}`);
        const pressed = await prisma.auditLog.findFirstOrThrow({ where: { tenantId: ws.tenantId, entityId: rule.id, action: 'AUTOMATION_RULE_RETRIGGERED' } });
        expect(pressed.userId).toBe(ws.owner.userId);
        expect(pressed.detailsJson).toMatchObject({ event: 'automation_rule_run_now' });

        // The Activity names the rule; linked for a reader of rules, not for a Viewer.
        const asOwner = await getWorkItemActivity(ws.owner, created.id);
        const entry = asOwner.items.find((e) => e.kind === 'comment' && e.id === comment.id);
        expect(entry?.automation).toEqual({ ruleId: rule.id, name: 'Comment when done', linkable: true });
        const asViewer = await getWorkItemActivity(viewer, created.id);
        expect(asViewer.items.find((e) => e.id === comment.id)?.automation).toEqual({ ruleId: rule.id, name: 'Comment when done', linkable: false });
        // A person's own write names no rule.
        expect(asOwner.items.filter((e) => e.automation === undefined).length).toBeGreaterThan(0);

        // Refusals: a rule that is off, an item of another project.
        const other = await createProject(ws.owner, { name: `${TAG} other`, keyPrefix: 'OTH', teamId: ws.teamId });
        const elsewhere = await createWorkItem(ws.owner, { projectId: other.id, typeId: ws.typeId, title: 'Elsewhere' });
        await expect(runAutomationRuleNow(ws.owner, rule.id, elsewhere.id)).rejects.toMatchObject({ status: 400 });
        await updateAutomationRule(ws.owner, rule.id, { status: 'DISABLED' }, rule.version);
        await expect(runAutomationRuleNow(ws.owner, rule.id, created.id)).rejects.toMatchObject({ status: 409 });
    });

    it('refuses Run now for a trigger whose item is not the event itself', async () => {
        const rule = await createAutomationRule(ws.owner, {
            name: 'On comments',
            projectId: ws.projectId,
            triggerEvent: 'COMMENT_ADDED',
            actionType: 'NOTIFY',
            actionConfig: { words: 'x', userIds: [ws.memberUserId] },
            status: 'ENABLED',
        });
        const created = await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Commented' });
        await expect(runAutomationRuleNow(ws.owner, rule.id, created.id)).rejects.toMatchObject({ status: 400 });
    });

    it('answers the Analytics tab: per day by status, rates over finished executions only', async () => {
        // Only this case's executions in the window.
        await prisma.automationExecution.deleteMany({ where: { tenantId: ws.tenantId } });
        const rule = await createAutomationRule(ws.owner, {
            name: 'Counted',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_CREATED',
            actionType: 'NOTIFY',
            actionConfig: { words: 'x', userIds: [ws.memberUserId] },
            status: 'ENABLED',
        });
        const now = new Date();
        const at = (h: number) => new Date(now.getTime() - h * 3_600_000);
        const base = { tenantId: ws.tenantId, ruleId: rule.id, ruleVersion: 1, triggerEvent: 'WORK_ITEM_CREATED', entityType: 'WorkItem', entityId: 'x', depth: 0, triggeredBy: 'EVENT' as const };
        const rows = [
            { ...base, status: 'SUCCEEDED' as const, startedAt: at(2), finishedAt: new Date(at(2).getTime() + 500), createdAt: at(2) },
            { ...base, status: 'FAILED' as const, failureReason: 'FIELD_SET_UNMET', startedAt: at(3), finishedAt: new Date(at(3).getTime() + 1500), createdAt: at(3) },
            { ...base, status: 'SKIPPED' as const, failureReason: 'CONDITIONS_NOT_MET', createdAt: at(4) },
            { ...base, status: 'SUCCEEDED' as const, startedAt: at(24 * 40), finishedAt: at(24 * 40), createdAt: at(24 * 40) },
        ];
        await prisma.automationExecution.createMany({ data: rows.map((r, i) => ({ ...r, idempotencyKey: `${TAG}-analytics-${i}`, payloadJson: {} })) });
        const figures = await getAutomationAnalytics(ws.member, 30, now);
        expect(figures).toMatchObject({ windowDays: 30, totalExecutions: 3, finishedExecutions: 2, successRate: 50, failureRate: 50, truncated: false });
        expect(figures.topRules).toEqual([expect.objectContaining({ ruleId: rule.id, name: 'Counted', count: 3, failed: 1, successRate: 50 })]);
        expect(figures.slowestRules).toEqual([expect.objectContaining({ ruleId: rule.id, averageMs: 1000, finished: 2 })]);
        expect(figures.reasons.map((r) => r.code).sort()).toEqual(['CONDITIONS_NOT_MET', 'FIELD_SET_UNMET']);
        expect(figures.enabledRules).toBeGreaterThanOrEqual(1);
        await expect(getAutomationAnalytics(viewer, 30, now)).rejects.toMatchObject({ status: 403 });
    });

    it('publishes an automationRule notice after each rule write, naming its project', async () => {
        const rule = await createAutomationRule(ws.owner, {
            name: 'Noticed',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_CREATED',
            actionType: 'NOTIFY',
            actionConfig: { words: 'x', userIds: [ws.memberUserId] },
            status: 'ENABLED',
        });
        const ofRule = () => mockPublished.flatMap((p) => p.notices).filter((n) => n.kind === 'automationRule' && n.id === rule.id);
        expect(ofRule()).toEqual([{ kind: 'automationRule', id: rule.id, projectId: ws.projectId }]);
        const updated = await updateAutomationRule(ws.owner, rule.id, { name: 'Noticed again' }, rule.version);
        expect(ofRule()).toHaveLength(2);

        // An execution's bookkeeping on the rule (its last execution) publishes none.
        mockPublished.length = 0;
        events.length = 0;
        await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Runs it' });
        await drain();
        expect((await executionsOf(rule.id)).length).toBe(1);
        expect(ofRule()).toEqual([]);

        await archiveAutomationRule(ws.owner, rule.id, updated.version);
        expect(ofRule()).toHaveLength(1);
    });
});
