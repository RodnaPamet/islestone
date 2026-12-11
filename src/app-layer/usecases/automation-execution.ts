/**
 * The execution log (sub-phase 5.1a; docs/porting/maps/5.1.md, "The model",
 * rule 11; owner decision 623). Read under `automations.view`; a person with
 * `automations.manage` may cancel an execution not yet finished, or run a
 * rule again on an earlier execution's event ("Run again": no automatic
 * retry exists). Both are audited; nothing else writes an execution's status
 * but the engine and the watchdog.
 *
 * Written fresh for Islestone.
 */
import { randomUUID } from 'node:crypto';

import type { AutomationExecutionStatus } from '@prisma/client';

import { runInTenantContext } from '@/lib/db-context';
import { ConflictError, badRequest, notFound } from '@/lib/errors/types';

import { conditionsOf, eventFromPayload, triggerMatches } from '../automation/engine';
import { hasConditions, itemMeetsConditions } from '../automation/conditions';
import { AUTOMATION_EVENTS, isKnownAutomationEvent } from '../automation/events';
import { visibleProjects } from '../policies/project-visibility';
import { assertCanReadWorkItems } from '../policies/work-item.policies';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import type { SerializedAutomationEvent } from '../jobs/types';
import { logEvent } from '../events/audit';
import { enqueue } from '../jobs/queue';
import { assertCanManageAutomations, assertCanReadAutomations, assertWritesRuleAsPerson } from '../policies/automation.policies';
import { AutomationExecutionRepository, EXECUTION_PAGE_MAX, type AutomationExecutionRow } from '../repositories/AutomationExecutionRepository';
import { AutomationRuleRepository } from '../repositories/AutomationRuleRepository';
import type { RequestContext } from '../types';

export interface AutomationExecutionDto {
    id: string;
    ruleId: string;
    ruleVersion: number;
    triggerEvent: string;
    entityType: string;
    entityId: string;
    rootExecutionId: string | null;
    sourceExecutionId: string | null;
    depth: number;
    triggeredBy: string;
    triggeredByUserId: string | null;
    status: AutomationExecutionStatus;
    failureReason: string | null;
    failureDetail: string | null;
    outcome: unknown;
    payload: unknown;
    startedAt: string | null;
    finishedAt: string | null;
    createdAt: string;
}

export function toExecutionDto(row: AutomationExecutionRow): AutomationExecutionDto {
    return {
        id: row.id,
        ruleId: row.ruleId,
        ruleVersion: row.ruleVersion,
        triggerEvent: row.triggerEvent,
        entityType: row.entityType,
        entityId: row.entityId,
        rootExecutionId: row.rootExecutionId,
        sourceExecutionId: row.sourceExecutionId,
        depth: row.depth,
        triggeredBy: row.triggeredBy,
        triggeredByUserId: row.triggeredByUserId,
        status: row.status,
        failureReason: row.failureReason,
        failureDetail: row.failureDetail,
        outcome: row.outcomeJson,
        payload: row.payloadJson,
        startedAt: row.startedAt?.toISOString() ?? null,
        finishedAt: row.finishedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
    };
}

function encodeCursor(row: { createdAt: Date; id: string }): string {
    return Buffer.from(JSON.stringify([row.createdAt.toISOString(), row.id])).toString('base64url');
}

function decodeCursor(raw: string | undefined): { createdAt: Date; id: string } | undefined {
    if (!raw) return undefined;
    try {
        const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
        if (Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string') {
            const createdAt = new Date(v[0]);
            if (!Number.isNaN(createdAt.getTime())) return { createdAt, id: v[1] };
        }
    } catch {
        // fall through
    }
    throw badRequest('Invalid cursor.');
}

export async function listAutomationExecutions(
    ctx: RequestContext,
    query: { ruleId?: string; status?: AutomationExecutionStatus; rootExecutionId?: string; limit?: number; cursor?: string },
): Promise<{ items: AutomationExecutionDto[]; nextCursor: string | null }> {
    assertCanReadAutomations(ctx);
    const limit = Math.min(query.limit ?? 50, EXECUTION_PAGE_MAX);
    const before = decodeCursor(query.cursor);
    return runInTenantContext(ctx, async (db) => {
        if (query.ruleId && !(await AutomationRuleRepository.getById(db, ctx.tenantId, query.ruleId))) throw notFound('Automation rule not found');
        const rows = await AutomationExecutionRepository.listPage(db, ctx.tenantId, { ruleId: query.ruleId, status: query.status, rootExecutionId: query.rootExecutionId }, { limit, before });
        const page = rows.slice(0, limit);
        return { items: page.map(toExecutionDto), nextCursor: rows.length > limit && page.length > 0 ? encodeCursor(page[page.length - 1]!) : null };
    });
}

export async function getAutomationExecution(ctx: RequestContext, id: string): Promise<AutomationExecutionDto> {
    assertCanReadAutomations(ctx);
    return runInTenantContext(ctx, async (db) => {
        const row = await AutomationExecutionRepository.getById(db, ctx.tenantId, id);
        if (!row) throw notFound('Automation execution not found');
        return toExecutionDto(row);
    });
}

/** A person's cancel of an execution not yet finished; a running action is not interrupted, its result is not recorded. */
export async function cancelAutomationExecution(ctx: RequestContext, id: string): Promise<AutomationExecutionDto> {
    assertCanManageAutomations(ctx);
    assertWritesRuleAsPerson(ctx);
    return runInTenantContext(ctx, async (db) => {
        const row = await AutomationExecutionRepository.getById(db, ctx.tenantId, id);
        if (!row) throw notFound('Automation execution not found');
        if (!(await AutomationExecutionRepository.cancel(db, ctx.tenantId, id, new Date()))) {
            throw new ConflictError('The execution has finished.', { reason: 'EXECUTION_FINISHED', status: row.status });
        }
        await logEvent(db, ctx, {
            action: 'AUTOMATION_EXECUTION_CANCELLED',
            entityType: 'AutomationExecution',
            entityId: id,
            details: 'An automation execution was cancelled',
            detailsJson: { category: 'status_change', entityName: 'AutomationExecution', fromStatus: row.status, toStatus: 'CANCELLED' },
            metadata: { ruleId: row.ruleId },
        });
        return toExecutionDto((await AutomationExecutionRepository.getById(db, ctx.tenantId, id))!);
    });
}

/**
 * "Run again" (decision 623): the earlier execution's stored event, for its
 * rule alone, as a new execution (`MANUAL`, naming the person). The rule must
 * be On and not held; its conditions and limits apply as to any execution.
 */
export async function retriggerAutomationRule(ctx: RequestContext, ruleId: string, executionId: string): Promise<{ queued: true }> {
    assertCanManageAutomations(ctx);
    assertWritesRuleAsPerson(ctx);
    const event = await runInTenantContext(ctx, async (db) => {
        const rule = await AutomationRuleRepository.getById(db, ctx.tenantId, ruleId);
        if (!rule || rule.deletedAt) throw notFound('Automation rule not found');
        if (rule.status !== 'ENABLED' || rule.heldAt) throw new ConflictError('Turn the rule on before running it again.', { reason: 'RULE_NOT_ON' });
        const source = await AutomationExecutionRepository.getById(db, ctx.tenantId, executionId);
        if (!source || source.ruleId !== ruleId) throw notFound('Automation execution not found');
        const stored = eventFromPayload(ctx.tenantId, source.payloadJson);
        if (!stored) throw new ConflictError('The execution’s event cannot be read.', { reason: 'EVENT_UNREADABLE' });
        await logEvent(db, ctx, {
            action: 'AUTOMATION_RULE_RETRIGGERED',
            entityType: 'AutomationRule',
            entityId: ruleId,
            details: 'An automation rule was run again',
            detailsJson: { category: 'custom', event: 'automation_rule_retriggered', ruleId, executionId },
            metadata: { executionId },
        });
        // A re-run is a new event: its own key, depth 0 (a person's act).
        return { ...stored, stableKey: `${stored.stableKey}:rerun:${randomUUID()}`, data: Object.fromEntries(Object.entries(stored.data).filter(([k]) => k !== '__automationChain')) };
    });
    await enqueue('automation-event-dispatch', { tenantId: ctx.tenantId, event, targetRuleId: ruleId, triggeredBy: 'MANUAL', triggeredByUserId: ctx.userId });
    return { queued: true };
}

/** Can a rule on this trigger run on an item a person names? Only when its event is about the item itself. */
export function triggerRunsOnItem(triggerEvent: string): boolean {
    return isKnownAutomationEvent(triggerEvent) && AUTOMATION_EVENTS[triggerEvent].item === 'entity' && AUTOMATION_EVENTS[triggerEvent].entityType === 'WorkItem';
}

/**
 * "Run now" on an item (5.1b; the map's "The builder"): the rule run once on
 * a work item the person can read, as a new execution (`MANUAL`, naming the
 * person, depth 0). The event is made from the item, so the rule's trigger
 * filter (about the event's own fields) is set aside; its conditions and
 * limits apply as to any execution. Only a rule whose trigger is about the
 * item itself takes one (`RUN_NOW_NEEDS_ITEM_TRIGGER`); a project rule only
 * its project's items (`OUT_OF_SCOPE`). Audited `AUTOMATION_RULE_RETRIGGERED`
 * naming the item.
 */
export async function runAutomationRuleNow(ctx: RequestContext, ruleId: string, workItemId: string): Promise<{ queued: true }> {
    assertCanManageAutomations(ctx);
    assertWritesRuleAsPerson(ctx);
    assertCanReadWorkItems(ctx);
    const event = await runInTenantContext(ctx, async (db) => {
        const rule = await AutomationRuleRepository.getById(db, ctx.tenantId, ruleId);
        if (!rule || rule.deletedAt) throw notFound('Automation rule not found');
        if (rule.status !== 'ENABLED' || rule.heldAt) throw new ConflictError('Turn the rule on before running it.', { reason: 'RULE_NOT_ON' });
        if (!triggerRunsOnItem(rule.triggerEvent)) {
            throw badRequest('This rule’s trigger is not about a work item, so it cannot be run on one.', { reason: 'RUN_NOW_NEEDS_ITEM_TRIGGER' });
        }
        const item = await WorkItemRepository.findVisible(db, ctx, await visibleProjects(ctx, db), workItemId);
        if (!item) throw notFound('Work item not found');
        if (rule.projectId && rule.projectId !== item.projectId) {
            throw badRequest('The rule belongs to another project.', { reason: 'OUT_OF_SCOPE' });
        }
        await logEvent(db, ctx, {
            action: 'AUTOMATION_RULE_RETRIGGERED',
            entityType: 'AutomationRule',
            entityId: ruleId,
            details: 'An automation rule was run on a work item',
            detailsJson: { category: 'custom', event: 'automation_rule_run_now', ruleId, workItemId },
            metadata: { workItemId },
        });
        const made: SerializedAutomationEvent = {
            event: rule.triggerEvent,
            tenantId: ctx.tenantId,
            entityType: 'WorkItem',
            entityId: item.id,
            actorUserId: ctx.userId,
            actorType: 'USER',
            emittedAt: new Date().toISOString(),
            stableKey: `${item.id}:run-now:${randomUUID()}`,
            data: { projectId: item.projectId, teamId: item.teamId, version: item.version },
        };
        return made;
    });
    await enqueue('automation-event-dispatch', { tenantId: ctx.tenantId, event, targetRuleId: ruleId, triggeredBy: 'MANUAL', triggeredByUserId: ctx.userId, runNow: true });
    return { queued: true };
}

export interface AutomationDryRunDto {
    trigger: { sample: 'execution' | 'none'; executionId: string | null; matches: boolean | null };
    item: { id: string; key: string; title: string } | null;
    conditions: { met: boolean } | null;
    outOfScope: boolean;
    wouldAct: boolean;
    reason: 'OFF' | 'HELD' | 'FILTER_NOT_MATCHED' | 'CONDITIONS_NOT_MET' | 'OUT_OF_SCOPE' | 'ITEM_NOT_FOUND' | null;
}

/**
 * "Test" (5.1b; the source's dry run): what the rule would do, writing
 * nothing. The trigger filter is judged on an earlier execution's stored
 * event (the one named, else the rule's newest); the conditions on the item
 * named, else that event's item, read as the caller (a reader of automations
 * who reads work items), never as the automation. No row, audit entry or job.
 */
export async function dryRunAutomationRule(ctx: RequestContext, ruleId: string, input: { workItemId?: string; executionId?: string }): Promise<AutomationDryRunDto> {
    assertCanReadAutomations(ctx);
    const read = await runInTenantContext(ctx, async (db) => {
        const rule = await AutomationRuleRepository.getById(db, ctx.tenantId, ruleId);
        if (!rule || rule.deletedAt) throw notFound('Automation rule not found');
        let sample: AutomationExecutionRow | null = null;
        if (input.executionId) {
            sample = await AutomationExecutionRepository.getById(db, ctx.tenantId, input.executionId);
            if (!sample || sample.ruleId !== ruleId) throw notFound('Automation execution not found');
        } else if (!input.workItemId) {
            sample = (await AutomationExecutionRepository.listPage(db, ctx.tenantId, { ruleId }, { limit: 1 }))[0] ?? null;
        }
        const event = sample ? eventFromPayload(ctx.tenantId, sample.payloadJson) : null;
        const itemId = input.workItemId ?? (event && triggerRunsOnItem(event.event) ? event.entityId : null);
        let item: { id: string; key: string; title: string; projectId: string } | null = null;
        let itemMissing = false;
        if (itemId) {
            if (!(ctx.appPermissions?.work_items?.view === true)) itemMissing = true;
            else {
                const row = await WorkItemRepository.findVisible(db, ctx, await visibleProjects(ctx, db), itemId);
                if (row) item = { id: row.id, key: `${row.project.keyPrefix}-${row.number}`, title: row.title, projectId: row.projectId };
                else itemMissing = true;
            }
        }
        return { rule, sample, event, item, itemMissing, named: !!input.workItemId };
    });
    const { rule, sample, event, item, itemMissing, named } = read;
    if (named && itemMissing) throw notFound('Work item not found');
    const matches = event ? triggerMatches(rule, event) : null;
    const conditions = conditionsOf(rule);
    const outOfScope = !!(item && rule.projectId && rule.projectId !== item.projectId);
    const met = item && hasConditions(conditions) && !outOfScope ? await itemMeetsConditions(ctx, item.id, conditions!) : null;
    let reason: AutomationDryRunDto['reason'] = null;
    if (rule.heldAt) reason = 'HELD';
    else if (rule.status !== 'ENABLED') reason = 'OFF';
    else if (outOfScope) reason = 'OUT_OF_SCOPE';
    else if (matches === false && !named) reason = 'FILTER_NOT_MATCHED';
    else if (hasConditions(conditions) && !item) reason = 'ITEM_NOT_FOUND';
    else if (met === false) reason = 'CONDITIONS_NOT_MET';
    return {
        trigger: { sample: sample ? 'execution' : 'none', executionId: sample?.id ?? null, matches },
        item: item ? { id: item.id, key: item.key, title: item.title } : null,
        conditions: met === null ? null : { met },
        outOfScope,
        wouldAct: reason === null,
        reason,
    };
}
