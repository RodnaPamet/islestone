/**
 * Automation rules and the workspace's execution limits (sub-phase 5.1a;
 * docs/porting/maps/5.1.md, "The model", "Keys" and rules 8 to 11; owner
 * decisions 612, 616, 617, 622 and 623).
 *
 * The only writer of `AutomationRule` and `TenantAutomationSettings`. Every
 * save, by a person holding `automations.manage` (never an API key, an
 * agent, a job or an automation, rule 10):
 *
 *   - names a trigger in the catalogue (a reserved one is 400
 *     `TRIGGER_RESERVED`), a filter over that event's own fields, and item
 *     conditions or an item action only for an event about an item;
 *   - checks the action's configuration against its one schema, sanitises its
 *     text, and stores it encrypted (`actionConfigJson`);
 *   - refuses a saver who does not hold a key the action will hold (403
 *     `ACTION_KEY_MISSING`, audited `AUTHZ_DENIED`): the rule writes as the
 *     system user with those keys, so nobody makes it do what they could not
 *     (decision 617);
 *   - takes the workspace's rule lock first and refuses a Next or Otherwise
 *     rule that closes a cycle (409 `RULE_WOULD_CYCLE`);
 *   - names its version in `If-Match` on a change (428 without, 409 on a
 *     moved version).
 *
 * Since 5.1d a rule on a date trigger or a recurring trigger carries its
 * schedule (`scheduleConfig`, `src/lib/automation/schedule.ts`; decision 620),
 * and no other rule does (400 `SCHEDULE_REQUIRED` / `SCHEDULE_NOT_ALLOWED`); at
 * most 50 recurring rules are On in a workspace (409 `RECURRING_LIMIT`,
 * decision 632), counted under the workspace's rule lock; an On recurring rule
 * stores its next fire (`nextFireAt`) on every save. "Call webhook" names a
 * live webhook of the workspace or of the rule's own project, and its saver
 * holds `integrations.manage` (decision 659).
 *
 * Turning a held rule On takes it off hold and resets its failure count
 * (decision 623). Archive is the delete: no row is removed. Audit entries
 * carry ids, the trigger and the action type, never the configuration's text.
 *
 * Written fresh for Islestone, after inflect-compliance's
 * `automation-rules.ts` at 5528464fc54a8681956f3b9ce23ca9c075f0420e
 * (BUSL-1.1): its cycle check over the chain's edges kept as pattern.
 */
import type { AutomationActionType, AutomationRuleStatus, Prisma } from '@prisma/client';
import { Prisma as PrismaNs } from '@prisma/client';

import { appendAuditEntryOrQueue } from '@/lib/audit';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { AppError, ConflictError, badRequest, notFound } from '@/lib/errors/types';
import { recordAutomationRuleCreated } from '@/lib/observability/business-metrics';
import { logger } from '@/lib/observability/logger';
import { hasPermission, type PermissionKey } from '@/lib/security/permission-key';
import { sanitizePlainText } from '@/lib/security/sanitize';

import { saveKeysFor } from '@/lib/automation/action-keys';
import { RECURRING_RULES_MAX, parseScheduleConfig, scheduleKindFor, type ScheduleConfig } from '@/lib/automation/schedule';
import { AUTOMATION_EVENT_FIELDS } from '../automation/event-fields';
import { eventHasItem, isKnownAutomationEvent, isReservedAutomationEvent, type AutomationEventName } from '../automation/events';
import { fieldsOfFilter, isFilterGroup } from '../automation/filters';
import { logEvent } from '../events/audit';
import { ringAutomationManagers } from '../notifications/automation';
import { resolveTenantSlugForLinks } from '../notifications/tenant-link';
import { assertCanManageAutomations, assertCanReadAutomations, assertWritesRuleAsPerson } from '../policies/automation.policies';
import { visibleProjects } from '../policies/project-visibility';
import { AutomationUsageRepository } from '../repositories/AutomationExecutionRepository';
import { AutomationRuleRepository, type AutomationRuleRow, type AutomationRuleWrite } from '../repositories/AutomationRuleRepository';
import { ProjectRepository } from '../repositories/ProjectRepository';
import { WebhookRepository } from '../repositories/WebhookRepository';
import { ChatRepository } from '../repositories/ChatRepository';
import {
    AUTOMATION_DEFAULT_LIMITS,
    parseActionConfig,
    type AutomationActionConfig,
    type CreateAutomationRuleInput,
    type UpdateAutomationRuleInput,
} from '../schemas/automation.schemas';
import type { RequestContext } from '../types';
import { nextFireFor } from './automation-schedule';

/** A rule as the API answers it: its configuration decrypted for a reader of automations, never audited. */
export interface AutomationRuleDto {
    id: string;
    projectId: string | null;
    name: string;
    description: string | null;
    status: AutomationRuleStatus;
    held: { at: string; reason: string } | null;
    triggerEvent: string;
    triggerFilter: unknown;
    conditions: unknown;
    /** 5.1d: a date trigger's offset or a recurring schedule; null for an event trigger. */
    scheduleConfig: ScheduleConfig | null;
    /** 5.1d: an On recurring rule's next fire. */
    nextFireAt: string | null;
    actionType: AutomationActionType;
    actionConfig: unknown;
    nextRuleId: string | null;
    elseRuleId: string | null;
    nextRuleDelayMinutes: number;
    timeoutMinutes: number | null;
    priority: number;
    consecutiveFailures: number;
    version: number;
    lastExecutedAt: string | null;
    createdByUserId: string;
    updatedByUserId: string;
    createdAt: string;
    updatedAt: string;
}

export function toRuleDto(row: AutomationRuleRow): AutomationRuleDto {
    let actionConfig: unknown = null;
    try {
        actionConfig = typeof row.actionConfigJson === 'string' ? JSON.parse(row.actionConfigJson) : row.actionConfigJson;
    } catch {
        actionConfig = null;
    }
    return {
        id: row.id,
        projectId: row.projectId,
        name: row.name,
        description: row.description,
        status: row.status,
        held: row.heldAt && row.holdReason ? { at: row.heldAt.toISOString(), reason: row.holdReason } : null,
        triggerEvent: row.triggerEvent,
        triggerFilter: row.triggerFilterJson,
        conditions: row.conditionJson,
        scheduleConfig: row.scheduleConfigJson === null ? null : parseScheduleConfig(row.scheduleConfigJson),
        nextFireAt: row.nextFireAt?.toISOString() ?? null,
        actionType: row.actionType,
        actionConfig,
        nextRuleId: row.nextRuleId,
        elseRuleId: row.elseRuleId,
        nextRuleDelayMinutes: row.nextRuleDelayMinutes,
        timeoutMinutes: row.timeoutMinutes,
        priority: row.priority,
        consecutiveFailures: row.consecutiveFailures,
        version: row.version,
        lastExecutedAt: row.lastExecutedAt?.toISOString() ?? null,
        createdByUserId: row.createdByUserId,
        updatedByUserId: row.updatedByUserId,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
    };
}

const ITEM_ACTIONS: ReadonlySet<AutomationActionType> = new Set(['SET_FIELD', 'ASSIGN', 'ADD_COMMENT', 'ADD_REVIEW_STEP']);

/** The action's configuration checked, its text sanitised; a 400 naming the action otherwise. */
export function checkedActionConfig(actionType: AutomationActionType, raw: unknown): AutomationActionConfig {
    const parsed = parseActionConfig(actionType, raw);
    if (!parsed) throw badRequest('The action’s settings are not valid for its type.', { reason: 'ACTION_CONFIG_INVALID', actionType });
    switch (parsed.actionType) {
        case 'NOTIFY': {
            const words = sanitizePlainText(parsed.config.words).trim();
            if (!words) throw badRequest('A notice needs words.', { reason: 'ACTION_CONFIG_INVALID', actionType });
            return { actionType: 'NOTIFY', config: { ...parsed.config, words } };
        }
        case 'ADD_COMMENT': {
            const body = sanitizePlainText(parsed.config.body).trim();
            if (!body) throw badRequest('A comment needs text.', { reason: 'ACTION_CONFIG_INVALID', actionType });
            return { actionType: 'ADD_COMMENT', config: { ...parsed.config, body } };
        }
        case 'ADD_REVIEW_STEP': {
            const name = sanitizePlainText(parsed.config.name).trim();
            if (!name) throw badRequest('A review step needs a name.', { reason: 'ACTION_CONFIG_INVALID', actionType });
            return { actionType: 'ADD_REVIEW_STEP', config: { ...parsed.config, name, memberIds: [...new Set(parsed.config.memberIds)], recipientListIds: [...new Set(parsed.config.recipientListIds)] } };
        }
        case 'CREATE_WORK_ITEM': {
            if (parsed.config.title === undefined) return parsed;
            const title = sanitizePlainText(parsed.config.title).trim();
            if (!title) throw badRequest('A work item needs a title.', { reason: 'ACTION_CONFIG_INVALID', actionType });
            return { actionType: 'CREATE_WORK_ITEM', config: { ...parsed.config, title } };
        }
        default:
            return parsed;
    }
}

/** A refusal past the route's key (decision 617), audited as a route's denial is. */
async function refuseMissingKeys(ctx: RequestContext, ruleId: string | null, keys: readonly PermissionKey[]): Promise<never> {
    await appendAuditEntryOrQueue({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        actorType: 'USER',
        entity: 'AutomationRule',
        entityId: ruleId ?? 'new',
        action: 'AUTHZ_DENIED',
        details: 'An automation rule refused: its action needs keys the saver does not hold',
        detailsJson: { category: 'access', event: 'authz_denied', reason: 'ACTION_KEY_MISSING', role: ctx.role },
        requestId: ctx.requestId,
        metadataJson: { role: ctx.role, verb: 'save_automation_rule', keys: [...keys] },
    });
    throw badRequest('The rule’s action needs permissions you do not hold.', { reason: 'ACTION_KEY_MISSING', keys: [...keys] });
}

interface PlannedRule {
    projectId: string | null;
    triggerEvent: string;
    triggerFilter: unknown;
    conditions: Record<string, string[]> | null;
    schedule: ScheduleConfig | null;
    action: AutomationActionConfig;
    nextRuleId: string | null;
    elseRuleId: string | null;
}

/** A sent schedule checked against its own schema (the request's parse did that) or a stored one read back. */
function scheduleFrom(raw: unknown): ScheduleConfig | null {
    if (raw === null || raw === undefined) return null;
    const parsed = parseScheduleConfig(raw);
    if (!parsed) throw badRequest('The rule’s schedule is not valid.', { reason: 'SCHEDULE_INVALID' });
    return parsed;
}

/** Every check a whole rule must pass, create or change alike. */
async function checkRule(db: PrismaTx, ctx: RequestContext, ruleId: string | null, rule: PlannedRule): Promise<void> {
    if (isReservedAutomationEvent(rule.triggerEvent)) {
        throw badRequest('This trigger is not available yet.', { reason: 'TRIGGER_RESERVED', triggerEvent: rule.triggerEvent });
    }
    if (!isKnownAutomationEvent(rule.triggerEvent)) throw badRequest('Unknown trigger.', { reason: 'TRIGGER_UNKNOWN', triggerEvent: rule.triggerEvent });
    const event = rule.triggerEvent as AutomationEventName;
    if (rule.triggerFilter !== null && rule.triggerFilter !== undefined) {
        if (!isFilterGroup(rule.triggerFilter)) throw badRequest('The trigger’s filter is not valid.', { reason: 'FILTER_INVALID' });
        const known = new Set(AUTOMATION_EVENT_FIELDS[event]);
        const unknown = fieldsOfFilter(rule.triggerFilter).filter((f) => !known.has(f));
        if (unknown.length > 0) throw badRequest('The trigger’s filter names a field the event does not carry.', { reason: 'FILTER_FIELD_UNKNOWN', fields: unknown });
    }
    // 5.1d (decision 620): a schedule exactly for the triggers a schedule drives, of the trigger's kind.
    const kind = scheduleKindFor(event);
    if (kind === null && rule.schedule !== null) {
        throw badRequest('Only a date or recurring trigger takes a schedule.', { reason: 'SCHEDULE_NOT_ALLOWED' });
    }
    if (kind !== null && (rule.schedule === null || rule.schedule.kind !== kind)) {
        throw badRequest(kind === 'DATE' ? 'A date trigger needs its days before or after.' : 'A recurring rule needs its schedule.', { reason: 'SCHEDULE_REQUIRED', kind });
    }
    // A cycle is its team's, not a project's: its start reaches workspace rules only.
    if (event === 'CYCLE_STARTED' && rule.projectId) {
        throw badRequest('A cycle’s start is heard by workspace rules only.', { reason: 'TRIGGER_WORKSPACE_ONLY' });
    }
    const hasItem = eventHasItem(event);
    const conditionCount = rule.conditions ? Object.values(rule.conditions).filter((v) => v.length > 0).length : 0;
    if (conditionCount > 0 && !hasItem) throw badRequest('Conditions test a work item, and this trigger has none.', { reason: 'CONDITIONS_NEED_ITEM' });
    if (ITEM_ACTIONS.has(rule.action.actionType) && !hasItem) {
        throw badRequest('This action changes a work item, and this trigger has none.', { reason: 'ACTION_NEEDS_ITEM' });
    }
    if (rule.action.actionType === 'NOTIFY' && rule.action.config.roles.length > 0 && !hasItem) {
        throw badRequest('The item’s people are named only for a trigger about a work item.', { reason: 'ACTION_NEEDS_ITEM' });
    }

    // The saver holds every key the rule will act with (decision 617), and
    // `integrations.manage` to point a rule at a webhook (5.1d) or (5.4b) at a
    // chat channel.
    const keys = saveKeysFor(rule.action);
    const missing = ctx.appPermissions ? keys.filter((k) => !hasPermission(ctx.appPermissions!, k)) : [];
    if (missing.length > 0) await refuseMissingKeys(ctx, ruleId, missing);

    // The rule's project: live, unarchived and visible to the saver.
    const v = await visibleProjects(ctx, db);
    const projectReadable = async (projectId: string) => {
        const p = await ProjectRepository.getAny(db, ctx, projectId);
        if (!p || p.deletedAt) throw notFound('Project not found');
        if (v.kind === 'GRANTED' && !v.projectIds.includes(p.id)) throw notFound('Project not found');
        if (p.archivedAt) throw new ConflictError('The project is archived.', { reason: 'PROJECT_ARCHIVED' });
    };
    if (rule.projectId) await projectReadable(rule.projectId);
    // "Call webhook" (decision 659): a live webhook of the workspace or of this rule's own project.
    if (rule.action.actionType === 'WEBHOOK') {
        const w = await WebhookRepository.getById(db, ctx.tenantId, rule.action.config.webhookId);
        if (!w || w.deletedAt) throw notFound('Webhook not found');
        if (w.projectId && w.projectId !== rule.projectId) {
            throw badRequest(rule.projectId ? 'A project’s rule calls the workspace’s webhooks or its own project’s.' : 'A workspace rule calls the workspace’s webhooks.', { reason: 'OUT_OF_SCOPE' });
        }
    }
    // Notify's chat channels (5.4b, C13): channels of this workspace (the map's
    // authority table). A channel Slack removed since stays nameable, so a rule
    // naming it can still be changed or turned off; its post fails
    // `CHAT_CHANNEL_GONE` until the rule names another.
    if (rule.action.actionType === 'NOTIFY' && rule.action.config.chatChannelIds.length > 0) {
        const found = await ChatRepository.channelsByIds(db, ctx, rule.action.config.chatChannelIds);
        const missing = rule.action.config.chatChannelIds.filter((id) => !found.some((c) => c.id === id));
        if (missing.length > 0) throw notFound('Chat channel not found');
    }
    if (rule.action.actionType === 'CREATE_WORK_ITEM') {
        const target = rule.action.config.projectId;
        if (rule.projectId && target !== rule.projectId) {
            throw badRequest('A project’s rule creates work items in its own project.', { reason: 'OUT_OF_SCOPE' });
        }
        await projectReadable(target);
    }

    // Next and Otherwise rules: live rules of this workspace, never a cycle.
    const targets = [rule.nextRuleId, rule.elseRuleId].filter((x): x is string => !!x);
    if (ruleId && targets.includes(ruleId)) throw new ConflictError('A rule cannot follow itself.', { reason: 'RULE_WOULD_CYCLE' });
    if (targets.length > 0) {
        const found = await AutomationRuleRepository.byIds(db, ctx.tenantId, targets);
        for (const id of targets) {
            const t = found.find((r) => r.id === id);
            if (!t || t.deletedAt) throw notFound('Next or Otherwise rule not found');
            if (t.projectId && rule.projectId && t.projectId !== rule.projectId) {
                throw badRequest('A Next or Otherwise rule belongs to this rule’s project or the workspace.', { reason: 'OUT_OF_SCOPE' });
            }
            if (t.projectId && !rule.projectId) {
                throw badRequest('A workspace rule’s Next or Otherwise rule is a workspace rule.', { reason: 'OUT_OF_SCOPE' });
            }
        }
        const edges = await AutomationRuleRepository.chainEdges(db, ctx.tenantId);
        if (chainWouldCycle(edges, ruleId ?? '__new__', targets)) {
            throw new ConflictError('This Next or Otherwise rule would lead back to this rule.', { reason: 'RULE_WOULD_CYCLE' });
        }
    }
}

/**
 * At most 50 recurring rules On in a workspace (decision 632): the 51st is a
 * 409 `RECURRING_LIMIT`. Read under the workspace's rule lock, which every
 * save takes first, so two saves cannot both take the last place.
 */
async function assertRecurringRoom(db: PrismaTx, ctx: RequestContext, ruleId: string | null, triggerEvent: string, status: AutomationRuleStatus): Promise<void> {
    if (triggerEvent !== 'RULE_SCHEDULE_FIRED' || status !== 'ENABLED') return;
    const others = await AutomationRuleRepository.countRecurringOn(db, ctx.tenantId, ruleId);
    if (others >= RECURRING_RULES_MAX) {
        throw new ConflictError(`A workspace has at most ${RECURRING_RULES_MAX} recurring rules on.`, { reason: 'RECURRING_LIMIT', limit: RECURRING_RULES_MAX });
    }
}

/** Whether `from`'s new edges to `targets` reach `from` again over the existing edges (a pure walk). */
export function chainWouldCycle(edges: ReadonlyArray<{ id: string; nextRuleId: string | null; elseRuleId: string | null }>, from: string, targets: readonly string[]): boolean {
    const out = new Map<string, string[]>();
    for (const e of edges) {
        if (e.id === from) continue;
        out.set(e.id, [e.nextRuleId, e.elseRuleId].filter((x): x is string => !!x));
    }
    const seen = new Set<string>();
    const stack = [...targets];
    while (stack.length > 0) {
        const id = stack.pop()!;
        if (id === from) return true;
        if (seen.has(id)) continue;
        seen.add(id);
        stack.push(...(out.get(id) ?? []));
    }
    return false;
}

function jsonOrNull(v: unknown): Prisma.InputJsonValue | typeof PrismaNs.DbNull {
    return v === null || v === undefined ? PrismaNs.DbNull : (v as Prisma.InputJsonValue);
}

function conditionsOf(v: unknown): Record<string, string[]> | null {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const out: Record<string, string[]> = {};
    for (const [k, vals] of Object.entries(v as Record<string, unknown>)) if (Array.isArray(vals)) out[k] = vals.map(String);
    return Object.keys(out).length > 0 ? out : null;
}

export async function listAutomationRules(ctx: RequestContext, filters: { status?: AutomationRuleStatus; projectId?: string; triggerEvent?: string; held?: boolean } = {}) {
    assertCanReadAutomations(ctx);
    return runInTenantContext(ctx, async (db) => (await AutomationRuleRepository.list(db, ctx.tenantId, filters)).map(toRuleDto));
}

export async function getAutomationRule(ctx: RequestContext, id: string): Promise<AutomationRuleDto> {
    assertCanReadAutomations(ctx);
    return runInTenantContext(ctx, async (db) => {
        const row = await AutomationRuleRepository.getById(db, ctx.tenantId, id);
        if (!row) throw notFound('Automation rule not found');
        return toRuleDto(row);
    });
}

export async function createAutomationRule(ctx: RequestContext, input: CreateAutomationRuleInput): Promise<AutomationRuleDto> {
    assertCanManageAutomations(ctx);
    assertWritesRuleAsPerson(ctx);
    const action = checkedActionConfig(input.actionType, input.actionConfig);
    const name = sanitizePlainText(input.name).trim();
    if (!name) throw badRequest('A rule needs a name.');
    const description = input.description ? sanitizePlainText(input.description).trim() || null : null;
    const conditions = conditionsOf(input.conditions);
    const row = await runInTenantContext(ctx, async (db) => {
        await AutomationRuleRepository.lockWorkspaceRules(db, ctx.tenantId);
        const planned: PlannedRule = {
            projectId: input.projectId ?? null,
            triggerEvent: input.triggerEvent,
            triggerFilter: input.triggerFilter ?? null,
            conditions,
            schedule: scheduleFrom(input.scheduleConfig),
            action,
            nextRuleId: input.nextRuleId ?? null,
            elseRuleId: input.elseRuleId ?? null,
        };
        await checkRule(db, ctx, null, planned);
        const status = input.status ?? 'DRAFT';
        await assertRecurringRoom(db, ctx, null, planned.triggerEvent, status);
        const data: AutomationRuleWrite = {
            name,
            description,
            projectId: planned.projectId,
            status,
            triggerEvent: planned.triggerEvent,
            triggerFilterJson: jsonOrNull(planned.triggerFilter),
            conditionJson: jsonOrNull(conditions),
            scheduleConfigJson: jsonOrNull(planned.schedule),
            nextFireAt: await nextFireFor(db, ctx, { triggerEvent: planned.triggerEvent, status, projectId: planned.projectId, schedule: planned.schedule }, new Date()),
            actionType: action.actionType,
            actionConfigJson: JSON.stringify(action.config),
            nextRuleId: planned.nextRuleId,
            elseRuleId: planned.elseRuleId,
            nextRuleDelayMinutes: input.nextRuleDelayMinutes ?? 0,
            timeoutMinutes: input.timeoutMinutes ?? null,
            priority: input.priority ?? 0,
        };
        const created = await AutomationRuleRepository.create(db, ctx.tenantId, ctx.userId, data);
        await logEvent(db, ctx, {
            action: 'AUTOMATION_RULE_CREATED',
            entityType: 'AutomationRule',
            entityId: created.id,
            details: 'An automation rule was created',
            detailsJson: { category: 'entity_lifecycle', entityName: 'AutomationRule', operation: 'created', summary: 'AUTOMATION_RULE_CREATED' },
            metadata: { projectId: created.projectId, triggerEvent: created.triggerEvent, actionType: created.actionType, status: created.status, ...(created.scheduleConfigJson ? { schedule: created.scheduleConfigJson } : {}) },
        });
        return created;
    });
    recordAutomationRuleCreated();
    return toRuleDto(row);
}

export async function updateAutomationRule(ctx: RequestContext, id: string, input: UpdateAutomationRuleInput, expectedVersion: number | undefined): Promise<AutomationRuleDto> {
    assertCanManageAutomations(ctx);
    assertWritesRuleAsPerson(ctx);
    if (expectedVersion === undefined) throw new AppError('Send the rule’s version in an If-Match header.', 'PRECONDITION_REQUIRED', 428);
    const row = await runInTenantContext(ctx, async (db) => {
        await AutomationRuleRepository.lockWorkspaceRules(db, ctx.tenantId);
        await AutomationRuleRepository.lockForWrite(db, ctx.tenantId, id);
        const before = await AutomationRuleRepository.getById(db, ctx.tenantId, id);
        if (!before) throw notFound('Automation rule not found');
        if (before.deletedAt) throw new ConflictError('The rule is archived.', { reason: 'RULE_ARCHIVED' });
        if (before.version !== expectedVersion) {
            throw new ConflictError('The rule changed since you read it.', { reason: 'VERSION_CONFLICT', version: before.version, rule: toRuleDto(before) });
        }
        const actionType = input.actionType ?? before.actionType;
        const rawConfig = input.actionConfig !== undefined ? input.actionConfig : toRuleDto(before).actionConfig;
        const action = checkedActionConfig(actionType, rawConfig);
        const conditions = input.conditions !== undefined ? conditionsOf(input.conditions) : conditionsOf(before.conditionJson);
        const triggerEvent = input.triggerEvent ?? before.triggerEvent;
        // A schedule not sent is kept while the trigger still takes one of its kind.
        const stored = before.scheduleConfigJson === null ? null : parseScheduleConfig(before.scheduleConfigJson);
        const schedule = input.scheduleConfig !== undefined ? scheduleFrom(input.scheduleConfig) : stored && scheduleKindFor(triggerEvent) === stored.kind ? stored : null;
        const planned: PlannedRule = {
            projectId: before.projectId,
            triggerEvent,
            triggerFilter: input.triggerFilter !== undefined ? input.triggerFilter : before.triggerFilterJson,
            conditions,
            schedule,
            action,
            nextRuleId: input.nextRuleId !== undefined ? input.nextRuleId : before.nextRuleId,
            elseRuleId: input.elseRuleId !== undefined ? input.elseRuleId : before.elseRuleId,
        };
        await checkRule(db, ctx, id, planned);
        const status = input.status ?? before.status;
        await assertRecurringRoom(db, ctx, id, planned.triggerEvent, status);
        const changed = (Object.keys(input) as Array<keyof UpdateAutomationRuleInput>).filter((k) => input[k] !== undefined);
        const turningOn = input.status === 'ENABLED' && (before.status !== 'ENABLED' || before.heldAt !== null);
        // The next fire is kept while nothing it depends on changed (a rename skips no fire), else worked out again.
        const sameSchedule = JSON.stringify(stored) === JSON.stringify(schedule) && triggerEvent === before.triggerEvent && status === before.status && !turningOn;
        const nextFireAt =
            sameSchedule && before.nextFireAt
                ? before.nextFireAt
                : await nextFireFor(db, ctx, { triggerEvent, status, projectId: before.projectId, schedule }, new Date());
        const data: Parameters<typeof AutomationRuleRepository.updateVersioned>[5] = {
            ...(input.name !== undefined ? { name: sanitizePlainText(input.name).trim() || before.name } : {}),
            ...(input.description !== undefined ? { description: input.description ? sanitizePlainText(input.description).trim() || null : null } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            triggerEvent: planned.triggerEvent,
            triggerFilterJson: jsonOrNull(planned.triggerFilter),
            conditionJson: jsonOrNull(conditions),
            scheduleConfigJson: jsonOrNull(schedule),
            nextFireAt,
            actionType: action.actionType,
            actionConfigJson: JSON.stringify(action.config),
            nextRuleId: planned.nextRuleId,
            elseRuleId: planned.elseRuleId,
            ...(input.nextRuleDelayMinutes !== undefined ? { nextRuleDelayMinutes: input.nextRuleDelayMinutes } : {}),
            ...(input.timeoutMinutes !== undefined ? { timeoutMinutes: input.timeoutMinutes } : {}),
            ...(input.priority !== undefined ? { priority: input.priority } : {}),
            // A person turning a rule On takes it off hold (decision 623).
            ...(turningOn ? { heldAt: null, holdReason: null, consecutiveFailures: 0 } : {}),
        };
        const after = await AutomationRuleRepository.updateVersioned(db, ctx.tenantId, id, expectedVersion, ctx.userId, data);
        if (!after) throw new ConflictError('The rule changed since you read it.', { reason: 'VERSION_CONFLICT' });
        await logEvent(db, ctx, {
            action: 'AUTOMATION_RULE_UPDATED',
            entityType: 'AutomationRule',
            entityId: id,
            details: 'An automation rule was changed',
            detailsJson: { category: 'entity_lifecycle', entityName: 'AutomationRule', operation: 'updated', changedFields: changed },
            metadata: { changedFields: changed, version: after.version },
        });
        if (input.status !== undefined && (input.status !== before.status || turningOn)) {
            const on = input.status === 'ENABLED';
            await logEvent(db, ctx, {
                action: on ? 'AUTOMATION_RULE_TURNED_ON' : 'AUTOMATION_RULE_TURNED_OFF',
                entityType: 'AutomationRule',
                entityId: id,
                details: on ? 'An automation rule was turned on' : 'An automation rule was turned off',
                detailsJson: { category: 'status_change', entityName: 'AutomationRule', fromStatus: before.heldAt ? 'held' : before.status, toStatus: input.status },
                metadata: { fromStatus: before.status, toStatus: input.status, ...(before.heldAt ? { tookOffHold: before.holdReason } : {}) },
            });
        }
        return after;
    });
    return toRuleDto(row);
}

/** Archive a rule: the delete (no row is removed; its executions stay for their window). */
export async function archiveAutomationRule(ctx: RequestContext, id: string, expectedVersion: number | undefined): Promise<{ archived: true }> {
    assertCanManageAutomations(ctx);
    assertWritesRuleAsPerson(ctx);
    await runInTenantContext(ctx, async (db) => {
        await AutomationRuleRepository.lockForWrite(db, ctx.tenantId, id);
        const before = await AutomationRuleRepository.getById(db, ctx.tenantId, id);
        if (!before || before.deletedAt) throw notFound('Automation rule not found');
        const version = expectedVersion ?? before.version;
        const after = await AutomationRuleRepository.updateVersioned(db, ctx.tenantId, id, version, ctx.userId, { status: 'ARCHIVED', deletedAt: new Date(), nextFireAt: null });
        if (!after) throw new ConflictError('The rule changed since you read it.', { reason: 'VERSION_CONFLICT', version: before.version });
        await logEvent(db, ctx, {
            action: 'AUTOMATION_RULE_ARCHIVED',
            entityType: 'AutomationRule',
            entityId: id,
            details: 'An automation rule was archived',
            detailsJson: { category: 'entity_lifecycle', entityName: 'AutomationRule', operation: 'deleted', summary: 'AUTOMATION_RULE_ARCHIVED' },
            metadata: { fromStatus: before.status },
        });
    });
    return { archived: true };
}

// ─── Execution limits (decision 622) ─────────────────────────────────

export interface AutomationSettingsDto {
    workspaceHourlyLimit: number;
    ruleHourlyLimit: number;
    maxWorkspaceHourlyLimit: number;
    maxRuleHourlyLimit: number;
    version: number;
}

export async function getAutomationSettings(ctx: RequestContext): Promise<AutomationSettingsDto> {
    assertCanReadAutomations(ctx);
    return runInTenantContext(ctx, async (db) => {
        const row = await AutomationUsageRepository.settings(db, ctx.tenantId);
        return {
            workspaceHourlyLimit: row?.workspaceHourlyLimit ?? AUTOMATION_DEFAULT_LIMITS.workspaceHourlyLimit,
            ruleHourlyLimit: row?.ruleHourlyLimit ?? AUTOMATION_DEFAULT_LIMITS.ruleHourlyLimit,
            maxWorkspaceHourlyLimit: AUTOMATION_DEFAULT_LIMITS.workspaceHourlyLimit,
            maxRuleHourlyLimit: AUTOMATION_DEFAULT_LIMITS.ruleHourlyLimit,
            version: row?.version ?? 0,
        };
    });
}

/** An Admin may lower the limits, never raise them past the deployment's (decision 622). */
export async function setAutomationSettings(ctx: RequestContext, input: { workspaceHourlyLimit: number; ruleHourlyLimit: number }, expectedVersion: number | undefined): Promise<AutomationSettingsDto> {
    assertCanManageAutomations(ctx);
    assertWritesRuleAsPerson(ctx);
    if (input.ruleHourlyLimit > input.workspaceHourlyLimit) {
        throw badRequest('A rule’s limit cannot be above the workspace’s.', { reason: 'LIMITS_INVALID' });
    }
    await runInTenantContext(ctx, async (db) => {
        const before = await AutomationUsageRepository.settings(db, ctx.tenantId);
        const current = before?.version ?? 0;
        if (expectedVersion !== undefined && expectedVersion !== current) {
            throw new ConflictError('The limits changed since you read them.', { reason: 'VERSION_CONFLICT', version: current });
        }
        await AutomationUsageRepository.upsertSettings(db, ctx.tenantId, input);
        await logEvent(db, ctx, {
            action: 'AUTOMATION_SETTINGS_SET',
            entityType: 'Tenant',
            entityId: ctx.tenantId,
            details: 'The automation execution limits were set',
            detailsJson: { category: 'entity_lifecycle', entityName: 'TenantAutomationSettings', operation: 'updated', changedFields: ['workspaceHourlyLimit', 'ruleHourlyLimit'] },
            metadata: { ...input, from: before ? { workspaceHourlyLimit: before.workspaceHourlyLimit, ruleHourlyLimit: before.ruleHourlyLimit } : null },
        });
    });
    return getAutomationSettings(ctx);
}

/**
 * After the COMMIT of a member's removal (decision 631): when they created
 * live rules, one `AUTOMATION_AUTHOR_LEFT` bell to the holders of
 * `automations.manage`. The rules keep running as Automation (decision 617);
 * nothing is held. Never throws: the removal has committed.
 */
export async function notifyAutomationCreatorLeft(ctx: RequestContext, userId: string): Promise<number> {
    try {
        return await runInTenantContext(ctx, async (db) => {
            const rules = await AutomationRuleRepository.liveCreatedBy(db, ctx.tenantId, userId, 50);
            if (rules.length === 0) return 0;
            const named = rules.slice(0, 3).map((r) => `"${r.name}"`).join(', ');
            const more = rules.length > 3 ? ` and ${rules.length - 3} more` : '';
            const slug = await resolveTenantSlugForLinks(db, ctx);
            const written = await ringAutomationManagers(db, ctx.tenantId, 'AUTOMATION_AUTHOR_LEFT', {
                body: `The person who created ${named}${more} has left this workspace. The rules keep running as Automation.`,
                linkUrl: slug ? `/t/${slug}/automations` : null,
                dedupe: `creator-left:${userId}`,
            });
            return written.created;
        });
    } catch (err) {
        logger.warn('automation creator-left bell not written', { component: 'automation', error: err instanceof Error ? err.name : 'unknown' });
        return 0;
    }
}
