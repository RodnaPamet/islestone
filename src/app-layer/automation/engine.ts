/**
 * The automation engine (sub-phase 5.1a; docs/porting/maps/5.1.md, "Loops,
 * floods and failing actions", "Who an automation acts as" and the map's
 * rules 1 to 11; owner decisions 612, 617, 621 to 623 and 626).
 *
 * Two entry points, each run by its job:
 *
 *   - `dispatchAutomationEvent`: one committed event against the workspace's
 *     rules on it (or one rule, for a person's "Run again").
 *   - `dispatchChainedRule`: a rule's Next rule (after a success) or
 *     Otherwise rule (after its conditions failed), on the source
 *     execution's event.
 *
 * Both reach `runRule`, which writes one `AutomationExecution` row per
 * attempt, keyed so a repeated job writes nothing twice (the source's
 * insert-to-claim), and records every refusal as a row with a code (rule 7):
 *
 *   1. depth past 5, counted across Next rules and the events an execution's
 *      own writes cause (`DEPTH_LIMIT`), and the same rule on the same entity
 *      under the same root (`REVISIT`), decision 621;
 *   2. the workspace's and the rule's executions this hour (`LIMIT_REACHED`,
 *      one bell an hour per scope), decision 622;
 *   3. the rule's project archived or deleted (held `PROJECT_ARCHIVED`);
 *   4. the item's conditions (`CONDITIONS_NOT_MET`, then the Otherwise rule);
 *   5. the action, as the system user narrowed to its keys (decision 617);
 *   6. ten failures in a row hold the rule (`REPEATED_FAILURES`), a named
 *      target gone holds it at once (`SETTING_GONE`), decision 623.
 *
 * No automatic retry: a failed action is a FAILED row (decision 623). The
 * engine's own failures (the database) throw to the job, whose retry is safe
 * because every write is keyed.
 */
import { randomUUID } from 'node:crypto';

import type { AutomationActionType, AutomationExecutionCause, AutomationRuleHold, Prisma } from '@prisma/client';

import { runInTenantContext } from '@/lib/db-context';
import { recordAutomationExecution } from '@/lib/observability/business-metrics';
import { logger } from '@/lib/observability/logger';
import { sanitizePlainText } from '@/lib/security/sanitize';

import { logEvent } from '../events/audit';
import { enqueue } from '../jobs/queue';
import type { AutomationEventDispatchPayload, AutomationRuleChainDispatchPayload, SerializedAutomationEvent } from '../jobs/types';
import { ringAutomationManagers } from '../notifications/automation';
import { resolveTenantSlugForLinks } from '../notifications/tenant-link';
import { AutomationExecutionRepository, AutomationUsageRepository } from '../repositories/AutomationExecutionRepository';
import { AutomationRuleRepository, type AutomationRuleRow } from '../repositories/AutomationRuleRepository';
import { ProjectRepository } from '../repositories/ProjectRepository';
import { AUTOMATION_DEFAULT_LIMITS, parseActionConfig, type AutomationActionConfig } from '../schemas/automation.schemas';
import type { RequestContext } from '../types';
import { executeAction, readItemSnapshot, type ActionEvent, type ActionResult, type ItemSnapshot } from './action-executor';
import { automationContext, automationEngineContext } from './automation-context';
import { hasConditions, itemMeetsConditions } from './conditions';
import { chainMarkOf } from './event-contracts';
import { AUTOMATION_EVENTS, isKnownAutomationEvent, isRuleScopedAutomationEvent, type AutomationEventName } from './events';
import { isFilterGroup, matchesFilter } from './filters';

/** The deepest execution that runs: depth 0 is a person's or a job's write (decision 621). */
export const AUTOMATION_MAX_DEPTH = 5;
/** The rules one event is matched against, read one past (the map's "Fan-out"). */
export const AUTOMATION_FANOUT_READ = 500;
/** The rules one event runs; the matching rest are recorded `LIMIT_REACHED`. */
export const AUTOMATION_FANOUT_RUN = 100;
/** Failures in a row that hold a rule (decision 623). */
export const AUTOMATION_HOLD_AFTER_FAILURES = 10;

export type RunOutcome =
    | { kind: 'duplicate' }
    | { kind: 'recorded'; executionId: string; status: 'SUCCEEDED' | 'FAILED' | 'SKIPPED' | 'CANCELLED'; reason: string | null };

export interface DispatchResult {
    matched: number;
    outcomes: RunOutcome[];
}

interface Lineage {
    depth: number;
    rootExecutionId: string | null;
    sourceExecutionId: string | null;
    triggeredBy: AutomationExecutionCause;
    triggeredByUserId: string | null;
    idempotencyKey: string;
}

function hourStartOf(at: Date): Date {
    return new Date(Math.floor(at.getTime() / 3_600_000) * 3_600_000);
}

/** The event's project: a project rule matches only its own project's events. */
function projectOfEvent(event: SerializedAutomationEvent): string | null {
    const p = event.data.projectId;
    return typeof p === 'string' ? p : null;
}

/** The work item an event is about, if any (`events.ts`). */
export function itemIdOfEvent(event: SerializedAutomationEvent): string | null {
    if (!isKnownAutomationEvent(event.event)) return null;
    const how = AUTOMATION_EVENTS[event.event].item;
    if (how === 'entity') return event.entityId;
    if (how === 'workItemId') {
        const w = event.data.workItemId;
        return typeof w === 'string' ? w : null;
    }
    return null;
}

/** The data a rule's filter reads: the event's own, never the chain mark. */
function filterableData(event: SerializedAutomationEvent): Record<string, unknown> {
    const { __automationChain: _mark, ...rest } = event.data;
    void _mark;
    return rest;
}

/** The stored event, ids and enums only (the map's rule 6): what the execution log keeps and a re-run replays. */
function payloadOf(event: SerializedAutomationEvent): Prisma.InputJsonValue {
    return {
        event: event.event,
        entityType: event.entityType,
        entityId: event.entityId,
        actorUserId: event.actorUserId,
        actorType: event.actorType,
        emittedAt: event.emittedAt,
        stableKey: event.stableKey,
        data: filterableData(event),
    } as Prisma.InputJsonValue;
}

/** Read a stored payload back into an event. */
export function eventFromPayload(tenantId: string, payload: unknown): SerializedAutomationEvent | null {
    if (!payload || typeof payload !== 'object') return null;
    const p = payload as Record<string, unknown>;
    if (typeof p.event !== 'string' || typeof p.entityType !== 'string' || typeof p.entityId !== 'string' || typeof p.stableKey !== 'string') return null;
    const data = p.data && typeof p.data === 'object' ? (p.data as Record<string, unknown>) : {};
    return {
        event: p.event,
        tenantId,
        entityType: p.entityType,
        entityId: p.entityId,
        actorUserId: typeof p.actorUserId === 'string' ? p.actorUserId : null,
        actorType: typeof p.actorType === 'string' ? p.actorType : null,
        emittedAt: typeof p.emittedAt === 'string' ? p.emittedAt : new Date().toISOString(),
        stableKey: p.stableKey,
        data,
    };
}

/** Does the rule's trigger filter pass on the event's own data? (Also "Test", 5.1b.) */
export function triggerMatches(rule: AutomationRuleRow, event: SerializedAutomationEvent): boolean {
    const filter = rule.triggerFilterJson;
    if (filter === null || filter === undefined) return true;
    if (!isFilterGroup(filter)) return false;
    return matchesFilter(filterableData(event), filter);
}

export function conditionsOf(rule: AutomationRuleRow): Record<string, string[]> | null {
    const c = rule.conditionJson;
    if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(c as Record<string, unknown>)) {
        if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === 'string');
    }
    return out;
}

function actionOf(rule: AutomationRuleRow): AutomationActionConfig | null {
    try {
        const raw = typeof rule.actionConfigJson === 'string' ? (JSON.parse(rule.actionConfigJson) as unknown) : rule.actionConfigJson;
        return parseActionConfig(rule.actionType as AutomationActionType, raw);
    } catch {
        return null;
    }
}

/**
 * One committed event: the workspace's live rules on it matched by their
 * trigger filter (a mismatch writes nothing), the first 100 run, the rest
 * recorded `LIMIT_REACHED`.
 */
export async function dispatchAutomationEvent(payload: AutomationEventDispatchPayload, now: () => Date = () => new Date()): Promise<DispatchResult> {
    const event = payload.event;
    if (event.tenantId !== payload.tenantId || !isKnownAutomationEvent(event.event)) {
        logger.warn('automation event refused', { component: 'automation', event: event.event });
        return { matched: 0, outcomes: [] };
    }
    // A date trigger or a recurring fire (5.1d) is emitted for one rule, never broadcast.
    if (isRuleScopedAutomationEvent(event.event) && payload.targetRuleId === undefined) {
        logger.warn('automation rule-scoped event without its rule refused', { component: 'automation', event: event.event });
        return { matched: 0, outcomes: [] };
    }
    const engine = await automationEngineContext(payload.tenantId);
    const slug = await runInTenantContext(engine, (db) => resolveTenantSlugForLinks(db, engine));
    const candidates = await runInTenantContext(engine, (db) =>
        AutomationRuleRepository.listForEvent(db, payload.tenantId, event.event, projectOfEvent(event), AUTOMATION_FANOUT_READ + 1, payload.targetRuleId),
    );
    if (candidates.length > AUTOMATION_FANOUT_READ) {
        logger.warn('automation event matched more rules than are read', { component: 'automation', event: event.event, read: AUTOMATION_FANOUT_READ });
    }
    // "Run now" on an item (5.1b) names one rule and an event made from the item, whose own
    // fields are not the trigger's: its filter is set aside, its conditions still apply.
    const runNow = payload.runNow === true && payload.targetRuleId !== undefined;
    const matching = candidates.slice(0, AUTOMATION_FANOUT_READ).filter((r) => (runNow ? r.id === payload.targetRuleId : triggerMatches(r, event)));
    const mark = chainMarkOf(event.data);
    const manual = payload.triggeredBy === 'MANUAL';
    // A date trigger or a recurring fire (5.1d) runs the one rule it was emitted for.
    const scheduled = (payload.triggeredBy === 'SCHEDULE' || payload.triggeredBy === 'RECURRING') && payload.targetRuleId !== undefined ? payload.triggeredBy : null;
    const outcomes: RunOutcome[] = [];
    for (const [index, rule] of matching.entries()) {
        const lineage: Lineage = {
            depth: mark?.depth ?? 0,
            rootExecutionId: mark?.rootExecutionId ?? null,
            sourceExecutionId: mark?.sourceExecutionId ?? null,
            triggeredBy: manual ? 'MANUAL' : (scheduled ?? 'EVENT'),
            triggeredByUserId: manual ? (payload.triggeredByUserId ?? null) : null,
            idempotencyKey: manual ? `${rule.id}:manual:${randomUUID()}` : `${rule.id}:${event.stableKey}`,
        };
        if (index >= AUTOMATION_FANOUT_RUN) {
            // guardrail-allow: n+1 — the excess past 100 matching rules, at most 400 rows, each recorded (the map's "Fan-out").
            outcomes.push(await recordSkip(engine, rule, event, lineage, 'LIMIT_REACHED', 'More than 100 rules matched one event.'));
            continue;
        }
        // guardrail-allow: n+1 — one rule at a time, at most 100: each its own row, limits and action.
        outcomes.push(await runRule(engine, slug, rule, event, lineage, now));
    }
    return { matched: matching.length, outcomes };
}

/** A rule's Next or Otherwise rule, on its source execution's event (decision 612). */
export async function dispatchChainedRule(payload: AutomationRuleChainDispatchPayload, now: () => Date = () => new Date()): Promise<RunOutcome | null> {
    const engine = await automationEngineContext(payload.tenantId);
    const read = await runInTenantContext(engine, async (db) => {
        const source = await AutomationExecutionRepository.getById(db, payload.tenantId, payload.sourceExecutionId);
        const rule = await AutomationRuleRepository.getById(db, payload.tenantId, payload.ruleId);
        const slug = await resolveTenantSlugForLinks(db, engine);
        return { source, rule, slug };
    });
    const { source, rule, slug } = read;
    if (!source || !rule) return null;
    const event = eventFromPayload(payload.tenantId, source.payloadJson);
    if (!event) return null;
    // A rule turned off, held or archived since is not run: there is nothing to record against.
    if (rule.status !== 'ENABLED' || rule.heldAt || rule.deletedAt) return null;
    const lineage: Lineage = {
        depth: source.depth + 1,
        rootExecutionId: source.rootExecutionId ?? source.id,
        sourceExecutionId: source.id,
        triggeredBy: 'NEXT_RULE',
        triggeredByUserId: null,
        idempotencyKey: `${source.id}:${payload.branch}`,
    };
    // A project rule never runs on another project's event.
    if (rule.projectId && rule.projectId !== projectOfEvent(event)) {
        return recordSkip(engine, rule, event, lineage, 'OUT_OF_SCOPE', 'The Next rule belongs to another project.');
    }
    return runRule(engine, slug, rule, event, lineage, now);
}

async function recordSkip(engine: RequestContext, rule: AutomationRuleRow, event: SerializedAutomationEvent, lineage: Lineage, code: string, detail: string | null): Promise<RunOutcome> {
    const id = await runInTenantContext(engine, (db) =>
        AutomationExecutionRepository.insertOnce(db, engine.tenantId, { ...insertOf(rule, event, lineage), status: 'SKIPPED', failureReason: code, failureDetail: detail }, new Date()),
    );
    if (!id) return { kind: 'duplicate' };
    recordAutomationExecution({ status: 'SKIPPED', reason: code, triggeredBy: lineage.triggeredBy });
    return { kind: 'recorded', executionId: id, status: 'SKIPPED', reason: code };
}

function insertOf(rule: AutomationRuleRow, event: SerializedAutomationEvent, lineage: Lineage) {
    return {
        ruleId: rule.id,
        ruleVersion: rule.version,
        triggerEvent: event.event,
        entityType: event.entityType,
        entityId: event.entityId,
        idempotencyKey: lineage.idempotencyKey,
        rootExecutionId: lineage.rootExecutionId,
        sourceExecutionId: lineage.sourceExecutionId,
        depth: Math.min(lineage.depth, AUTOMATION_MAX_DEPTH + 1),
        triggeredBy: lineage.triggeredBy,
        triggeredByUserId: lineage.triggeredByUserId,
        payloadJson: payloadOf(event),
    };
}

/** Run one rule for one event: record, refuse or act, settle, then hold or chain. */
async function runRule(engine: RequestContext, slug: string | null, rule: AutomationRuleRow, event: SerializedAutomationEvent, lineage: Lineage, now: () => Date): Promise<RunOutcome> {
    const tenantId = engine.tenantId;
    // 1. Depth and revisit (decision 621), before anything is counted.
    if (lineage.depth > AUTOMATION_MAX_DEPTH) return recordSkip(engine, rule, event, lineage, 'DEPTH_LIMIT', null);
    if (lineage.rootExecutionId) {
        const ran = await runInTenantContext(engine, (db) => AutomationExecutionRepository.ranUnderRoot(db, tenantId, rule.id, event.entityId, lineage.rootExecutionId!));
        if (ran) return recordSkip(engine, rule, event, lineage, 'REVISIT', null);
    }

    // 2. Record PENDING, count it, claim it (decision 622), in one transaction.
    const at = now();
    const hourStart = hourStartOf(at);
    const start = await runInTenantContext(engine, async (db) => {
        const id = await AutomationExecutionRepository.insertOnce(db, tenantId, { ...insertOf(rule, event, lineage), status: 'PENDING' }, at);
        if (!id) return { kind: 'duplicate' as const };
        const limits = (await AutomationUsageRepository.settings(db, tenantId)) ?? AUTOMATION_DEFAULT_LIMITS;
        const verdict = await AutomationUsageRepository.countExecution(db, tenantId, rule.id, hourStart, { workspace: limits.workspaceHourlyLimit, rule: limits.ruleHourlyLimit });
        if (verdict !== 'ok') {
            await AutomationExecutionRepository.skipPending(db, tenantId, id, 'LIMIT_REACHED', at);
            const scope = verdict === 'workspace' ? 'workspace' : `rule:${rule.id}`;
            const ring = await AutomationUsageRepository.claimLimitBell(db, tenantId, scope, hourStart, at);
            return { kind: 'limited' as const, id, ring, scope: verdict };
        }
        if (!(await AutomationExecutionRepository.claim(db, tenantId, id, at))) return { kind: 'gone' as const, id };
        return { kind: 'claimed' as const, id };
    });
    if (start.kind === 'duplicate') return { kind: 'duplicate' };
    if (start.kind === 'gone') return { kind: 'recorded', executionId: start.id, status: 'CANCELLED', reason: 'CANCELLED_BY_PERSON' };
    if (start.kind === 'limited') {
        recordAutomationExecution({ status: 'SKIPPED', reason: 'LIMIT_REACHED', triggeredBy: lineage.triggeredBy });
        if (start.ring) await ringLimitReached(engine, slug, rule, start.scope, hourStart);
        return { kind: 'recorded', executionId: start.id, status: 'SKIPPED', reason: 'LIMIT_REACHED' };
    }
    const executionId = start.id;
    const result = await act(engine, slug, rule, event, lineage, executionId);
    return settle(engine, slug, rule, event, lineage, executionId, result, now());
}

/** Everything between the claim and the settle; never throws for an action's refusal. */
async function act(engine: RequestContext, slug: string | null, rule: AutomationRuleRow, event: SerializedAutomationEvent, lineage: Lineage, executionId: string): Promise<ActionResult & { hold?: AutomationRuleHold }> {
    const tenantId = engine.tenantId;
    // 3. The rule's project: archived or deleted holds the rule.
    if (rule.projectId) {
        const project = await runInTenantContext(engine, (db) => ProjectRepository.getAny(db, engine, rule.projectId!));
        if (!project || project.deletedAt || project.archivedAt) return { status: 'SKIPPED', code: 'PROJECT_ARCHIVED', hold: 'PROJECT_ARCHIVED' };
    }
    const action = actionOf(rule);
    if (!action) return { status: 'FAILED', code: 'CONFIG_INVALID' };
    const mark = { ruleId: rule.id, executionId, rootExecutionId: lineage.rootExecutionId ?? executionId, depth: lineage.depth };
    const ctx = await automationContext({ tenantId, tenantSlug: slug ?? undefined, action, mark });

    // 4. The item and its conditions (decision 619).
    const itemId = itemIdOfEvent(event);
    let item: ItemSnapshot | null = null;
    if (itemId) {
        item = await readItemSnapshot(ctx, itemId);
        const needsItem = action.actionType === 'SET_FIELD' || action.actionType === 'ASSIGN' || action.actionType === 'ADD_COMMENT' || action.actionType === 'ADD_REVIEW_STEP';
        if (!item && needsItem) return { status: 'SKIPPED', code: 'ITEM_GONE' };
        if (item?.archived && needsItem) return { status: 'SKIPPED', code: 'PROJECT_ARCHIVED' };
    }
    const conditions = conditionsOf(rule);
    if (hasConditions(conditions)) {
        if (!item) return { status: 'SKIPPED', code: itemId ? 'ITEM_GONE' : 'NO_ITEM' };
        if (!(await itemMeetsConditions(ctx, item.id, conditions!))) return { status: 'SKIPPED', code: 'CONDITIONS_NOT_MET' };
    }

    // 5. The action, as the system user narrowed to its keys (decision 617).
    const actionEvent: ActionEvent = {
        tenantId,
        tenantSlug: slug,
        event: event.event as AutomationEventName,
        entityType: event.entityType,
        entityId: event.entityId,
        itemId,
        emittedAt: new Date(event.emittedAt),
        data: filterableData(event),
        executionId,
    };
    const result = await executeAction(ctx, { id: rule.id, name: rule.name, projectId: rule.projectId, action }, actionEvent, item);
    return result.status === 'FAILED' && result.hold ? { ...result, hold: result.hold } : result;
}

async function settle(
    engine: RequestContext,
    slug: string | null,
    rule: AutomationRuleRow,
    event: SerializedAutomationEvent,
    lineage: Lineage,
    executionId: string,
    result: ActionResult & { hold?: AutomationRuleHold },
    at: Date,
): Promise<RunOutcome> {
    const tenantId = engine.tenantId;
    const reason = result.status === 'SUCCEEDED' ? null : result.code;
    const detail = result.status === 'FAILED' && result.detail ? sanitizePlainText(result.detail).slice(0, 500) : null;
    const outcomeJson = result.status !== 'FAILED' && result.outcome ? (result.outcome as Prisma.InputJsonValue) : undefined;
    const after = await runInTenantContext(engine, async (db) => {
        const settled = await AutomationExecutionRepository.settle(db, tenantId, executionId, result.status, { failureReason: reason, failureDetail: detail, outcomeJson }, at);
        if (!settled) return { settled: false as const, held: null as AutomationRuleHold | null };
        let held: AutomationRuleHold | null = null;
        if (result.status === 'SUCCEEDED' || result.status === 'FAILED') {
            const failures = await AutomationRuleRepository.recordOutcome(db, tenantId, rule.id, result.status === 'FAILED', at);
            if (result.status === 'FAILED' && failures >= AUTOMATION_HOLD_AFTER_FAILURES) held = 'REPEATED_FAILURES';
        }
        if (result.hold) held = result.hold;
        if (held && (await AutomationRuleRepository.hold(db, tenantId, rule.id, held, at))) {
            await logEvent(db, engine, {
                action: 'AUTOMATION_RULE_HELD',
                entityType: 'AutomationRule',
                entityId: rule.id,
                details: 'An automation rule was put on hold',
                detailsJson: { category: 'status_change', entityName: 'AutomationRule', fromStatus: 'ENABLED', toStatus: 'held', reason: held },
                metadata: { holdReason: held, executionId },
            });
            return { settled: true as const, held };
        }
        return { settled: true as const, held: null };
    });
    if (!after.settled) {
        // Cancelled or timed out meanwhile: that record stands.
        return { kind: 'recorded', executionId, status: 'CANCELLED', reason: 'CANCELLED_BY_PERSON' };
    }
    recordAutomationExecution({ status: result.status, reason, triggeredBy: lineage.triggeredBy });
    if (after.held) await ringRuleHeld(engine, slug, rule, after.held);
    // 6. Next rule after a success, Otherwise rule after the conditions failed (decision 612).
    if (result.status === 'SUCCEEDED' && rule.nextRuleId) await enqueueChainedRule(tenantId, rule.nextRuleId, executionId, 'next', rule.nextRuleDelayMinutes);
    if (result.status === 'SKIPPED' && result.code === 'CONDITIONS_NOT_MET' && rule.elseRuleId) {
        await enqueueChainedRule(tenantId, rule.elseRuleId, executionId, 'otherwise', rule.nextRuleDelayMinutes);
    }
    void event;
    return { kind: 'recorded', executionId, status: result.status, reason };
}

/** Enqueue a Next or Otherwise rule; the chain key makes a repeated job write nothing twice. */
export async function enqueueChainedRule(tenantId: string, ruleId: string, sourceExecutionId: string, branch: 'next' | 'otherwise', delayMinutes: number): Promise<void> {
    try {
        await enqueue('automation-rule-chain-dispatch', { tenantId, ruleId, sourceExecutionId, branch }, delayMinutes > 0 ? { delay: delayMinutes * 60_000 } : undefined);
    } catch (err) {
        logger.error('automation next rule not enqueued', { component: 'automation', error: err instanceof Error ? err.name : 'unknown' });
    }
}

/** The Automations page, opened on the rule (decision 639: since 5.1b the bells link to the rule, no longer to Settings). */
function ruleLink(slug: string | null, ruleId: string | null): string | null {
    if (!slug) return null;
    return ruleId ? `/t/${slug}/automations?rule=${encodeURIComponent(ruleId)}` : `/t/${slug}/automations`;
}

async function ringRuleHeld(engine: RequestContext, slug: string | null, rule: AutomationRuleRow, held: AutomationRuleHold): Promise<void> {
    const why =
        held === 'REPEATED_FAILURES'
            ? 'it failed ten times in a row'
            : held === 'PROJECT_ARCHIVED'
              ? 'its project is archived or deleted'
              : 'something it names is gone';
    try {
        await runInTenantContext(engine, (db) =>
            ringAutomationManagers(db, engine.tenantId, 'AUTOMATION_RULE_HELD', {
                body: `The rule "${rule.name}" is on hold: ${why}.`,
                linkUrl: ruleLink(slug, rule.id),
                dedupe: `${rule.id}:held:${rule.version}:${held}`,
            }),
        );
    } catch (err) {
        logger.warn('automation hold bell not written', { component: 'automation', error: err instanceof Error ? err.name : 'unknown' });
    }
}

async function ringLimitReached(engine: RequestContext, slug: string | null, rule: AutomationRuleRow, scope: 'workspace' | 'rule', hourStart: Date): Promise<void> {
    const body =
        scope === 'workspace'
            ? 'Automations reached the workspace’s execution limit for this hour; executions past it are skipped.'
            : `The rule "${rule.name}" reached its execution limit for this hour; executions past it are skipped.`;
    try {
        await runInTenantContext(engine, (db) =>
            ringAutomationManagers(db, engine.tenantId, 'AUTOMATION_LIMIT_REACHED', {
                body,
                linkUrl: ruleLink(slug, scope === 'workspace' ? null : rule.id),
                dedupe: `${scope === 'workspace' ? 'workspace' : rule.id}:${hourStart.toISOString()}`,
            }),
        );
    } catch (err) {
        logger.warn('automation limit bell not written', { component: 'automation', error: err instanceof Error ? err.name : 'unknown' });
    }
}

export type { ActionResult } from './action-executor';
export type AutomationRunCause = AutomationExecutionCause;
