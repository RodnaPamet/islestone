/**
 * The automation engine (sub-phase 5.1a; docs/porting/maps/5.1.md, decisions
 * 612 to 634; ADR 0019; ISOLATION_TESTED: AutomationRule,
 * AutomationExecution, AutomationCreatedWorkItem, TenantAutomationSettings,
 * TenantAutomationUsage).
 *
 *   - rules: Owners and Admins build, Members read, Viewers neither; a change
 *     names its version; the action's configuration is stored encrypted;
 *     archive; every write audited with ids;
 *   - the bus dispatches after the commit and never from a rolled-back
 *     transaction (the map's rule 1);
 *   - an execution acts as the workspace's system user, narrowed to its
 *     action's keys, and its audit entries say `via`, the rule and the
 *     execution (decision 617);
 *   - a loop ends: a rule that comes round again under one root is refused
 *     `REVISIT`, and a cascade past depth 5 is refused `DEPTH_LIMIT`
 *     (decision 621);
 *   - a flood stops at the hourly limits, recorded `LIMIT_REACHED` with one
 *     bell a scope and hour (decision 622);
 *   - a failing action is never retried, and ten failures in a row hold the
 *     rule with a bell (decision 623); "Run again" replays one execution;
 *   - "Create work item" makes one open item per rule and source (626);
 *   - the watchdog, the 90-day purge (628) and the bell when a rule's creator
 *     leaves (631);
 *   - workspace B neither reads, changes nor plants A's rows in any of the
 *     five tables, and A's event never runs B's rules.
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

import { emitAutomationEvent, getAutomationBus } from '@/app-layer/automation';
import { toDispatchPayload } from '@/app-layer/automation/bus-bootstrap';
import type { AutomationDomainEvent } from '@/app-layer/automation/event-contracts';
import { dispatchAutomationEvent, dispatchChainedRule } from '@/app-layer/automation/engine';
import { processAutomationExecutionPurge, processAutomationWatchdog } from '@/app-layer/jobs/automation';
import { processNotificationDigest } from '@/app-layer/jobs/notification-digest';
import type { AutomationEventDispatchPayload, AutomationRuleChainDispatchPayload } from '@/app-layer/jobs/types';
import { AutomationExecutionRepository } from '@/app-layer/repositories/AutomationExecutionRepository';
import type { RequestContext } from '@/app-layer/types';
import { listAutomationExecutions, retriggerAutomationRule } from '@/app-layer/usecases/automation-execution';
import {
    archiveAutomationRule,
    createAutomationRule,
    getAutomationRule,
    listAutomationRules,
    setAutomationSettings,
    updateAutomationRule,
} from '@/app-layer/usecases/automation-rule';
import { createLabel } from '@/app-layer/usecases/label';
import { removeTenantMember } from '@/app-layer/usecases/tenant-admin';
import { createWorkItem, getWorkItem, setWorkItemState, updateWorkItem } from '@/app-layer/usecases/work-item';
import { addWorkItemLabels, removeWorkItemLabel } from '@/app-layer/usecases/work-item-collab';
import { verifyAuditChain } from '@/lib/audit';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { hashForLookup } from '@/lib/security/encryption';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { createWorkItemWorkspace, type WorkItemWorkspace } from '../helpers/work-item-workspace';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `auto${Date.now().toString(36)}`;

const events: AutomationDomainEvent[] = [];
/** Every event dispatched, in order. */
const seen: AutomationDomainEvent[] = [];

/**
 * Run every event and chained rule the writes left behind, as the worker would, until nothing is left. `at` fixes the
 * engine's clock, so a case that counts within an hour never straddles one.
 */
async function drain(at?: Date, max = 300): Promise<number> {
    const now = at ? () => at : undefined;
    let steps = 0;
    for (;;) {
        const job = mockJobs.findIndex((j) => j.name === 'automation-event-dispatch' || j.name === 'automation-rule-chain-dispatch');
        if (events.length === 0 && job < 0) return steps;
        if (++steps > max) throw new Error('the automations did not settle');
        if (events.length > 0) {
            const event = events.shift()!;
            seen.push(event);
            await dispatchAutomationEvent(toDispatchPayload(event), now);
            continue;
        }
        const [next] = mockJobs.splice(job, 1);
        if (next!.name === 'automation-rule-chain-dispatch') await dispatchChainedRule(next!.data as AutomationRuleChainDispatchPayload, now);
        else await dispatchAutomationEvent(next!.data as AutomationEventDispatchPayload, now);
    }
}

describeFn('automations: the engine (5.1a)', () => {
    let prisma: PrismaClient;
    let ws: WorkItemWorkspace;
    let admin: RequestContext;
    let adminMembershipId: string;
    let viewer: RequestContext;

    async function executionsOf(ruleId: string) {
        return prisma.automationExecution.findMany({ where: { tenantId: ws.tenantId, ruleId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    }

    async function item(title: string, extra: Record<string, unknown> = {}) {
        return createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title, ...extra });
    }

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        ws = await createWorkItemWorkspace(prisma, TAG);
        const adminUser = await prisma.user.create({ data: { email: `admin-${TAG}@example.test`, name: 'Ada Admin' } });
        adminMembershipId = (await prisma.tenantMembership.create({ data: { tenantId: ws.tenantId, userId: adminUser.id, role: 'ADMIN' } })).id;
        admin = makeRequestContext('ADMIN', { tenantId: ws.tenantId, userId: adminUser.id, tenantSlug: TAG, requestId: `${TAG}-a` });
        const viewerUser = await prisma.user.create({ data: { email: `viewer-${TAG}@example.test`, name: 'Vic Viewer' } });
        await prisma.tenantMembership.create({ data: { tenantId: ws.tenantId, userId: viewerUser.id, role: 'VIEWER' } });
        viewer = makeRequestContext('VIEWER', { tenantId: ws.tenantId, userId: viewerUser.id, tenantSlug: TAG, requestId: `${TAG}-v` });
        getAutomationBus().setDispatcher((e) => {
            events.push(e);
        });
    });

    beforeEach(async () => {
        events.length = 0;
        seen.length = 0;
        mockJobs.length = 0;
        // Each case starts with no live rule, so earlier cases' rules never fire here.
        await prisma.automationRule.updateMany({ where: { tenantId: ws.tenantId, deletedAt: null }, data: { status: 'ARCHIVED', deletedAt: new Date() } });
    });

    afterAll(async () => {
        getAutomationBus().reset();
        await resetDatabase(prisma);
    });

    it('Owners and Admins build rules, Members read them, Viewers neither; a change names its version; the action is stored encrypted', async () => {
        const rule = await createAutomationRule(admin, {
            name: 'Tell Max',
            triggerEvent: 'WORK_ITEM_CREATED',
            actionType: 'NOTIFY',
            actionConfig: { words: 'A new <b>item</b> {key}', userIds: [ws.memberUserId] },
            status: 'ENABLED',
        });
        expect(rule).toMatchObject({ status: 'ENABLED', version: 1, actionConfig: { words: 'A new item {key}' } });
        const stored = await prisma.automationRule.findUniqueOrThrow({ where: { id: rule.id } });
        expect(stored.actionConfigJson).toMatch(/^v[12]:/);
        expect(stored.actionConfigJson).not.toContain('A new');

        expect((await listAutomationRules(ws.member)).map((r) => r.id)).toContain(rule.id);
        expect((await getAutomationRule(ws.member, rule.id)).name).toBe('Tell Max');
        await expect(listAutomationRules(viewer)).rejects.toMatchObject({ status: 403 });
        await expect(createAutomationRule(ws.member, { name: 'x', triggerEvent: 'WORK_ITEM_CREATED', actionType: 'NOTIFY', actionConfig: { words: 'x', roles: ['ASSIGNEE'] } })).rejects.toMatchObject({ status: 403 });

        await expect(updateAutomationRule(admin, rule.id, { name: 'Renamed' }, undefined)).rejects.toMatchObject({ status: 428 });
        await expect(updateAutomationRule(admin, rule.id, { name: 'Renamed' }, 7)).rejects.toMatchObject({ status: 409 });
        expect(await updateAutomationRule(admin, rule.id, { name: 'Renamed' }, 1)).toMatchObject({ name: 'Renamed', version: 2 });

        // A reserved or unknown trigger, a bad filter field and a missing project are refused at save.
        await expect(createAutomationRule(admin, { name: 'x', triggerEvent: 'NO_SUCH_EVENT', actionType: 'NOTIFY', actionConfig: { words: 'x', roles: ['ASSIGNEE'] } })).rejects.toMatchObject({ status: 400 });
        await expect(
            createAutomationRule(admin, {
                name: 'x',
                triggerEvent: 'WORK_ITEM_CREATED',
                triggerFilter: { logic: 'AND', conditions: [{ field: 'title', operator: 'eq', value: 'secret' }] },
                actionType: 'NOTIFY',
                actionConfig: { words: 'x', roles: ['ASSIGNEE'] },
            }),
        ).rejects.toMatchObject({ status: 400 });

        await archiveAutomationRule(admin, rule.id, 2);
        expect((await listAutomationRules(ws.member)).map((r) => r.id)).not.toContain(rule.id);

        const entries = await prisma.auditLog.findMany({ where: { tenantId: ws.tenantId, entityId: rule.id }, orderBy: { createdAt: 'asc' } });
        expect(entries.map((e) => e.action)).toEqual(expect.arrayContaining(['AUTOMATION_RULE_CREATED', 'AUTOMATION_RULE_UPDATED', 'AUTOMATION_RULE_ARCHIVED']));
        for (const e of entries) expect(JSON.stringify(e.detailsJson ?? {})).not.toContain('A new');
    });

    it('dispatches only after the commit, and nothing from a rolled-back transaction', async () => {
        const created = await item('Committed');
        expect(events.map((e) => [e.event, e.entityId])).toEqual([['WORK_ITEM_CREATED', created.id]]);
        events.length = 0;

        await expect(
            runInTenantContext(ws.owner, async (db) => {
                await emitAutomationEvent(ws.owner, { event: 'WORK_ITEM_CREATED', entityType: 'WorkItem', entityId: created.id, stableKey: 'rolled-back', data: {} } as never, db);
                expect(events).toEqual([]);
                throw new Error('roll back');
            }),
        ).rejects.toThrow('roll back');
        expect(events).toEqual([]);
    });

    it('acts as the system user narrowed to its action, and says so in the audit trail', async () => {
        const rule = await createAutomationRule(ws.owner, {
            name: 'Start what is created',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_CREATED',
            actionType: 'SET_FIELD',
            actionConfig: { field: 'state', stateId: ws.states['In progress']!.id },
            status: 'ENABLED',
        });
        const created = await item('Moved by a rule');
        await drain();

        const [execution] = await executionsOf(rule.id);
        expect(execution).toMatchObject({ status: 'SUCCEEDED', depth: 0, triggeredBy: 'EVENT', entityId: created.id });
        expect((await getWorkItem(ws.owner, created.id)).stateId).toBe(ws.states['In progress']!.id);

        const changed = await prisma.auditLog.findFirstOrThrow({ where: { tenantId: ws.tenantId, entityId: created.id, action: 'WORK_ITEM_STATE_CHANGED' } });
        expect(changed.userId).toBe(`sys_${ws.tenantId}`);
        expect(changed.detailsJson).toMatchObject({ via: 'automation', ruleId: rule.id, executionId: execution!.id });

        // The state change it caused carries the cascade: one deeper, under this execution, as the system user.
        const caused = seen.find((e) => e.event === 'WORK_ITEM_STATE_CHANGED' && e.entityId === created.id)!;
        expect(caused).toMatchObject({ actorUserId: `sys_${ws.tenantId}`, actorType: 'AUTOMATION' });
        expect(caused.data.__automationChain).toEqual({ rootExecutionId: execution!.id, sourceExecutionId: execution!.id, depth: 1 });
        expect((await verifyAuditChain(ws.tenantId)).valid).toBe(true);
    });

    it('writes no audit row for the execution log itself, while its action is audited (decision 778)', async () => {
        const rule = await createAutomationRule(ws.owner, {
            name: 'Start what is created, quietly',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_CREATED',
            actionType: 'SET_FIELD',
            actionConfig: { field: 'state', stateId: ws.states['In progress']!.id },
            status: 'ENABLED',
        });
        const before = await prisma.auditLog.count({ where: { tenantId: ws.tenantId, entity: 'AutomationExecution' } });
        const created = await item('Moved by a quiet rule');
        await drain();

        // The execution was recorded, claimed and settled: three writes to the log.
        const [execution] = await executionsOf(rule.id);
        expect(execution).toMatchObject({ status: 'SUCCEEDED', entityId: created.id });
        expect(execution!.startedAt).not.toBeNull();
        expect(execution!.finishedAt).not.toBeNull();
        // None of them reached the audit trail.
        expect(await prisma.auditLog.count({ where: { tenantId: ws.tenantId, entity: 'AutomationExecution' } })).toBe(before);
        // What the action changed did, through the usecase it ran, naming the execution.
        const changed = await prisma.auditLog.findFirstOrThrow({ where: { tenantId: ws.tenantId, entityId: created.id, action: 'WORK_ITEM_STATE_CHANGED' } });
        expect(changed.detailsJson).toMatchObject({ via: 'automation', ruleId: rule.id, executionId: execution!.id });
        expect((await verifyAuditChain(ws.tenantId)).valid).toBe(true);
    });

    it('ends a loop: a rule that comes round again under one root is refused REVISIT', async () => {
        const inProgress = ws.states['In progress']!.id;
        const todo = ws.states['Todo']!.id;
        const a = await createAutomationRule(ws.owner, {
            name: 'Back to Todo',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_STATE_CHANGED',
            triggerFilter: { logic: 'AND', conditions: [{ field: 'toStateId', operator: 'eq', value: inProgress }] },
            actionType: 'SET_FIELD',
            actionConfig: { field: 'state', stateId: todo },
            status: 'ENABLED',
        });
        const b = await createAutomationRule(ws.owner, {
            name: 'On to In progress',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_STATE_CHANGED',
            triggerFilter: { logic: 'AND', conditions: [{ field: 'toStateId', operator: 'eq', value: todo }] },
            actionType: 'SET_FIELD',
            actionConfig: { field: 'state', stateId: inProgress },
            status: 'ENABLED',
        });
        const created = await item('Ping pong');
        events.length = 0;
        await setWorkItemState(ws.owner, created.id, { stateId: inProgress });
        await drain();

        const runsA = await executionsOf(a.id);
        const runsB = await executionsOf(b.id);
        expect(runsA.map((r) => [r.status, r.failureReason, r.depth])).toEqual([
            ['SUCCEEDED', null, 0],
            ['SKIPPED', 'REVISIT', 2],
        ]);
        expect(runsB.map((r) => [r.status, r.depth])).toEqual([['SUCCEEDED', 1]]);
        expect(runsB[0]!.rootExecutionId).toBe(runsA[0]!.id);
        expect(runsA[1]!.rootExecutionId).toBe(runsA[0]!.id);
    });

    it('ends a cascade past depth 5 with DEPTH_LIMIT', async () => {
        const labels = [];
        for (let i = 0; i <= 7; i += 1) labels.push(await createLabel(ws.owner, { name: `${TAG} depth ${i}` }));
        const rules = [];
        for (let i = 0; i <= 6; i += 1) {
            rules.push(
                await createAutomationRule(ws.owner, {
                    name: `Step ${i}`,
                    projectId: ws.projectId,
                    triggerEvent: 'WORK_ITEM_LABELS_CHANGED',
                    triggerFilter: { logic: 'AND', conditions: [{ field: 'added', operator: 'contains', value: labels[i]!.id }] },
                    actionType: 'SET_FIELD',
                    actionConfig: { field: 'labels', add: [labels[i + 1]!.id], remove: [] },
                    status: 'ENABLED',
                }),
            );
        }
        const created = await item('Deep');
        events.length = 0;
        await addWorkItemLabels(ws.owner, created.id, [labels[0]!.id]);
        await drain();

        for (let i = 0; i <= 5; i += 1) {
            expect((await executionsOf(rules[i]!.id)).map((r) => [r.status, r.depth])).toEqual([['SUCCEEDED', i]]);
        }
        expect((await executionsOf(rules[6]!.id)).map((r) => [r.status, r.failureReason, r.depth])).toEqual([['SKIPPED', 'DEPTH_LIMIT', 6]]);
        const held = await prisma.workItemLabel.findMany({ where: { workItemId: created.id }, select: { labelId: true } });
        expect(held.map((l) => l.labelId)).not.toContain(labels[7]!.id);
    });

    it('stops a flood at the hourly limits, with one bell a scope and hour', async () => {
        await setAutomationSettings(ws.owner, { workspaceHourlyLimit: 50, ruleHourlyLimit: 2 }, undefined);
        const label = await createLabel(ws.owner, { name: `${TAG} flood` });
        const rule = await createAutomationRule(ws.owner, {
            name: 'Tell Max of labels',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_LABELS_CHANGED',
            actionType: 'NOTIFY',
            actionConfig: { words: 'Labels changed on {key}', userIds: [ws.memberUserId] },
            status: 'ENABLED',
        });
        const created = await item('Flooded');
        events.length = 0;
        for (let i = 0; i < 3; i += 1) {
            await addWorkItemLabels(ws.owner, created.id, [label.id]);
            await removeWorkItemLabel(ws.owner, created.id, label.id);
        }
        // One fixed hour, mid-way, so the count never crosses into the next.
        await drain(new Date('2031-03-04T10:30:00Z'));

        const runs = await executionsOf(rule.id);
        expect(runs.map((r) => r.status)).toEqual(['SUCCEEDED', 'SUCCEEDED', 'SKIPPED', 'SKIPPED', 'SKIPPED', 'SKIPPED']);
        expect(runs.slice(2).every((r) => r.failureReason === 'LIMIT_REACHED')).toBe(true);
        const notices = await prisma.notification.count({ where: { tenantId: ws.tenantId, type: 'AUTOMATION_NOTICE', userId: ws.memberUserId } });
        expect(notices).toBe(2);
        // The notice's email is daily by default: the digest carries it, an item notice re-checked as an item's.
        await processNotificationDigest({ tenantId: ws.tenantId, now: new Date(Date.now() + 60_000) });
        const digests = await prisma.notificationOutbox.findMany({ where: { type: 'NOTIFICATION_DIGEST', dedupeKey: { contains: hashForLookup(`member-${TAG}@example.test`) } } });
        expect(digests).toHaveLength(1);
        expect(digests[0]!.bodyText).toContain(`Labels changed on ${created.key}`);
        // One bell to each holder of automations.manage (the owner and the admin), once this hour.
        const bells = await prisma.notification.findMany({ where: { tenantId: ws.tenantId, type: 'AUTOMATION_LIMIT_REACHED' }, select: { userId: true, linkUrl: true } });
        expect(bells.map((b) => b.userId).sort()).toEqual([admin.userId, ws.owner.userId].sort());
        // Decision 639 (5.1b): the bell opens the rule on the Automations page.
        expect(bells.every((b) => b.linkUrl?.endsWith(`/t/${TAG}/automations?rule=${rule.id}`))).toBe(true);
        await setAutomationSettings(ws.owner, { workspaceHourlyLimit: 5000, ruleHourlyLimit: 500 }, undefined);
    });

    it('never retries a failing action, holds the rule after ten failures in a row, and replays one execution on request', async () => {
        const label = await createLabel(ws.owner, { name: `${TAG} failing` });
        // The item starts far ahead, so a due date of the event day is refused every time.
        const created = await item('Failing', { startDate: '2099-01-01' });
        const rule = await createAutomationRule(ws.owner, {
            name: 'Due today',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_LABELS_CHANGED',
            actionType: 'SET_FIELD',
            actionConfig: { field: 'dueDate', value: { offsetDays: 0 } },
            status: 'ENABLED',
        });
        events.length = 0;
        for (let i = 0; i < 6; i += 1) {
            await addWorkItemLabels(ws.owner, created.id, [label.id]);
            await removeWorkItemLabel(ws.owner, created.id, label.id);
        }
        await drain();

        const runs = await executionsOf(rule.id);
        // Ten failures, then the rule is held and the last two events run nothing.
        expect(runs).toHaveLength(10);
        expect(runs.every((r) => r.status === 'FAILED')).toBe(true);
        const held = await getAutomationRule(ws.owner, rule.id);
        expect(held.held).toMatchObject({ reason: 'REPEATED_FAILURES' });
        expect(await prisma.auditLog.count({ where: { tenantId: ws.tenantId, entityId: rule.id, action: 'AUTOMATION_RULE_HELD' } })).toBe(1);
        const heldBells = await prisma.notification.findMany({ where: { tenantId: ws.tenantId, type: 'AUTOMATION_RULE_HELD' }, select: { linkUrl: true } });
        expect(heldBells.length).toBeGreaterThanOrEqual(2);
        expect(heldBells.every((b) => b.linkUrl?.endsWith(`/t/${TAG}/automations?rule=${rule.id}`))).toBe(true);

        // A held rule is not run again; turning it on clears the hold, and "Run again" replays one execution.
        await expect(retriggerAutomationRule(ws.owner, rule.id, runs[0]!.id)).rejects.toMatchObject({ status: 409 });
        await updateAutomationRule(ws.owner, rule.id, { actionConfig: { field: 'dueDate', value: { date: null } }, status: 'ENABLED' }, held.version);
        const on = await getAutomationRule(ws.owner, rule.id);
        expect(on).toMatchObject({ held: null, consecutiveFailures: 0 });
        await retriggerAutomationRule(ws.owner, rule.id, runs[0]!.id);
        await drain();
        const after = await executionsOf(rule.id);
        expect(after).toHaveLength(11);
        expect(after[10]).toMatchObject({ status: 'SUCCEEDED', triggeredBy: 'MANUAL', triggeredByUserId: ws.owner.userId, entityId: created.id });
    });

    it('creates one open item per rule and source', async () => {
        const label = await createLabel(ws.owner, { name: `${TAG} follow` });
        const rule = await createAutomationRule(ws.owner, {
            name: 'Follow up',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_LABELS_CHANGED',
            triggerFilter: { logic: 'AND', conditions: [{ field: 'added', operator: 'contains', value: label.id }] },
            actionType: 'CREATE_WORK_ITEM',
            actionConfig: { projectId: ws.projectId, typeId: ws.typeId, title: 'Follow up {key}' },
            status: 'ENABLED',
        });
        const source = await item('Source');
        events.length = 0;
        await addWorkItemLabels(ws.owner, source.id, [label.id]);
        await drain();
        await removeWorkItemLabel(ws.owner, source.id, label.id);
        await addWorkItemLabels(ws.owner, source.id, [label.id]);
        await drain();

        const runs = await executionsOf(rule.id);
        expect(runs.map((r) => [r.status, r.failureReason])).toEqual([
            ['SUCCEEDED', null],
            ['SKIPPED', 'OPEN_ITEM_EXISTS'],
        ]);
        const made = await prisma.automationCreatedWorkItem.findMany({ where: { tenantId: ws.tenantId, ruleId: rule.id } });
        expect(made).toHaveLength(1);
        const follow = await getWorkItem(ws.owner, made[0]!.workItemId);
        expect(follow.title).toBe(`Follow up ${source.key}`);
        expect(follow.createdByUserId).toBe(`sys_${ws.tenantId}`);

        // Closed, it no longer counts: the next event makes another.
        await setWorkItemState(ws.owner, follow.id, { stateId: ws.states['Done']!.id });
        await removeWorkItemLabel(ws.owner, source.id, label.id);
        await addWorkItemLabels(ws.owner, source.id, [label.id]);
        await drain();
        expect(await prisma.automationCreatedWorkItem.count({ where: { tenantId: ws.tenantId, ruleId: rule.id } })).toBe(2);
    });

    it('the watchdog ends what ran too long or never started, and the purge drops executions past 90 days', async () => {
        const rule = await createAutomationRule(ws.owner, {
            name: 'Watched',
            triggerEvent: 'WORK_ITEM_CREATED',
            actionType: 'NOTIFY',
            actionConfig: { words: 'x', roles: ['ASSIGNEE'] },
            status: 'DISABLED',
        });
        const now = new Date();
        const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);
        const base = {
            tenantId: ws.tenantId,
            ruleId: rule.id,
            ruleVersion: 1,
            triggerEvent: 'WORK_ITEM_CREATED',
            entityType: 'WorkItem',
            entityId: 'x',
            triggeredBy: 'EVENT' as const,
            payloadJson: {},
        };
        await prisma.automationExecution.createMany({
            data: [
                { ...base, idempotencyKey: `${TAG}-running`, status: 'RUNNING', startedAt: minutesAgo(20), createdAt: minutesAgo(20) },
                { ...base, idempotencyKey: `${TAG}-fresh`, status: 'RUNNING', startedAt: minutesAgo(2), createdAt: minutesAgo(2) },
                { ...base, idempotencyKey: `${TAG}-pending`, status: 'PENDING', createdAt: minutesAgo(40) },
                { ...base, idempotencyKey: `${TAG}-old`, status: 'SUCCEEDED', createdAt: new Date(now.getTime() - 91 * 86_400_000), finishedAt: new Date(now.getTime() - 91 * 86_400_000) },
            ],
        });
        await processAutomationWatchdog({ tenantId: ws.tenantId, now });
        const byKey = async (k: string) => prisma.automationExecution.findUnique({ where: { tenantId_idempotencyKey: { tenantId: ws.tenantId, idempotencyKey: `${TAG}-${k}` } } });
        expect(await byKey('running')).toMatchObject({ status: 'TIMED_OUT' });
        expect(await byKey('fresh')).toMatchObject({ status: 'RUNNING' });
        expect(await byKey('pending')).toMatchObject({ status: 'FAILED', failureReason: 'NEVER_STARTED' });

        await processAutomationExecutionPurge({ tenantId: ws.tenantId, now });
        expect(await byKey('old')).toBeNull();
        expect(await byKey('running')).not.toBeNull();
        expect(await prisma.auditLog.count({ where: { tenantId: ws.tenantId, action: 'AUTOMATION_EXECUTIONS_PURGED' } })).toBe(1);
    });

    it('rings the remaining builders when a rule’s creator leaves, naming the rule', async () => {
        await createAutomationRule(admin, {
            name: 'Ada’s rule',
            triggerEvent: 'WORK_ITEM_CREATED',
            actionType: 'NOTIFY',
            actionConfig: { words: 'x', roles: ['ASSIGNEE'] },
            status: 'ENABLED',
        });
        // A second admin, so Ada is not the workspace's last.
        const second = await prisma.user.create({ data: { email: `admin2-${TAG}@example.test`, name: 'Ben Admin' } });
        await prisma.tenantMembership.create({ data: { tenantId: ws.tenantId, userId: second.id, role: 'ADMIN' } });
        await removeTenantMember(ws.owner, { membershipId: adminMembershipId });
        const bells = await prisma.notification.findMany({ where: { tenantId: ws.tenantId, type: 'AUTOMATION_AUTHOR_LEFT' }, select: { userId: true, linkUrl: true } });
        expect(bells.map((b) => b.userId).sort()).toEqual([ws.owner.userId, second.id].sort());
        expect(bells.every((b) => b.linkUrl?.endsWith(`/t/${TAG}/automations`))).toBe(true);
    });

    it('updates the item through the versioned write, never past a person’s change', async () => {
        const rule = await createAutomationRule(ws.owner, {
            name: 'Urgent when created',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_CREATED',
            actionType: 'SET_FIELD',
            actionConfig: { field: 'priority', priority: 'URGENT' },
            status: 'ENABLED',
        });
        const created = await item('Versioned');
        // A person's change lands between the event and the execution.
        await updateWorkItem(ws.owner, created.id, { title: 'Renamed first' }, created.version);
        await drain();
        const after = await getWorkItem(ws.owner, created.id);
        expect(after).toMatchObject({ title: 'Renamed first', priority: 'URGENT' });
        expect((await executionsOf(rule.id))[0]).toMatchObject({ status: 'SUCCEEDED' });
        expect((await listAutomationExecutions(ws.member, { ruleId: rule.id })).items.map((e) => e.status)).toEqual(['SUCCEEDED']);
    });

    describe('two workspaces', () => {
        it('B neither reads, changes nor plants A’s rows, and A’s events never run B’s rules', async () => {
            const b = await createWorkItemWorkspace(prisma, `${TAG}b`);
            const ruleA = await createAutomationRule(ws.owner, {
                name: 'A’s rule',
                triggerEvent: 'WORK_ITEM_CREATED',
                actionType: 'NOTIFY',
                actionConfig: { words: 'x', userIds: [ws.memberUserId] },
                status: 'ENABLED',
            });
            const ruleB = await createAutomationRule(b.owner, {
                name: 'B’s rule',
                triggerEvent: 'WORK_ITEM_CREATED',
                actionType: 'NOTIFY',
                actionConfig: { words: 'x', userIds: [b.memberUserId] },
                status: 'ENABLED',
            });
            await item('In A');
            await drain();
            const executionA = (await executionsOf(ruleA.id))[0]!;
            expect(executionA.status).toBe('SUCCEEDED');
            expect(await prisma.automationExecution.count({ where: { ruleId: ruleB.id } })).toBe(0);
            expect(await prisma.automationCreatedWorkItem.count({ where: { tenantId: ws.tenantId } })).toBeGreaterThan(0);
            expect(await prisma.tenantAutomationSettings.count({ where: { tenantId: ws.tenantId } })).toBe(1);
            expect(await prisma.tenantAutomationUsage.count({ where: { tenantId: ws.tenantId } })).toBeGreaterThan(0);

            const tenantId = ws.tenantId;
            await expect(getAutomationRule(b.owner, ruleA.id)).rejects.toMatchObject({ status: 404 });
            await runInTenantContext(b.owner, async (db) => {
                expect(await db.automationRule.findMany({ where: { tenantId } })).toEqual([]);
                expect(await db.automationExecution.findMany({ where: { tenantId } })).toEqual([]);
                expect(await db.automationCreatedWorkItem.findMany({ where: { tenantId } })).toEqual([]);
                expect(await db.tenantAutomationSettings.findMany({ where: { tenantId } })).toEqual([]);
                expect(await db.tenantAutomationUsage.findMany({ where: { tenantId } })).toEqual([]);
                expect((await db.automationRule.updateMany({ where: { tenantId }, data: { name: 'Taken' } })).count).toBe(0);
                expect((await db.automationExecution.updateMany({ where: { tenantId }, data: { status: 'CANCELLED' } })).count).toBe(0);
                expect((await db.tenantAutomationSettings.updateMany({ where: { tenantId }, data: { ruleHourlyLimit: 1 } })).count).toBe(0);
                expect((await db.tenantAutomationUsage.updateMany({ where: { tenantId }, data: { executionCount: 0 } })).count).toBe(0);
                expect((await db.automationCreatedWorkItem.deleteMany({ where: { tenantId } })).count).toBe(0);
                expect((await db.automationExecution.deleteMany({ where: { tenantId } })).count).toBe(0);
            });
            await expect(
                runInTenantContext(b.owner, (db) => db.tenantAutomationSettings.create({ data: { tenantId, workspaceHourlyLimit: 1, ruleHourlyLimit: 1 } })),
            ).rejects.toThrow();
            await expect(
                runInTenantContext(b.owner, (db) => db.tenantAutomationUsage.create({ data: { tenantId, scope: 'workspace', hourStart: new Date() } })),
            ).rejects.toThrow();
            await expect(
                runInTenantContext(b.owner, (db) =>
                    AutomationExecutionRepository.insertOnce(
                        db,
                        tenantId,
                        { ruleId: ruleA.id, ruleVersion: 1, triggerEvent: 'WORK_ITEM_CREATED', entityType: 'WorkItem', entityId: 'x', idempotencyKey: 'planted', rootExecutionId: null, sourceExecutionId: null, depth: 0, triggeredBy: 'EVENT', triggeredByUserId: null, payloadJson: {}, status: 'PENDING' },
                        new Date(),
                    ),
                ),
            ).rejects.toThrow();
            await expect(
                runInTenantContext(b.owner, (db) =>
                    db.automationRule.create({ data: { tenantId, name: 'Planted', triggerEvent: 'WORK_ITEM_CREATED', actionType: 'NOTIFY', actionConfigJson: 'v2:x', createdByUserId: b.owner.userId, updatedByUserId: b.owner.userId } }),
                ),
            ).rejects.toThrow();
            await expect(
                runInTenantContext(b.owner, (db) =>
                    db.automationCreatedWorkItem.create({ data: { tenantId, ruleId: ruleA.id, sourceEntityId: 'x', workItemId: executionA.entityId } }),
                ),
            ).rejects.toThrow();

            // An event carrying another workspace's id is refused before any rule is read.
            const forged = toDispatchPayload({ event: 'WORK_ITEM_CREATED', tenantId, entityType: 'WorkItem', entityId: 'x', actorUserId: null, actorType: 'USER', emittedAt: new Date(), stableKey: 'forged', data: {} } as unknown as AutomationDomainEvent);
            expect(await dispatchAutomationEvent({ ...forged, tenantId: b.tenantId })).toEqual({ matched: 0, outcomes: [] });
            expect(await prisma.automationRule.findUniqueOrThrow({ where: { id: ruleA.id } })).toMatchObject({ name: 'A’s rule' });
        });
    });
});
