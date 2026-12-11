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

import { eventFromPayload } from '../automation/engine';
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
