/**
 * Zod schemas for automation rules, executions and limits (sub-phase 5.1a;
 * docs/porting/maps/5.1.md, "The model", "Actions" and "Keys").
 *
 * One schema per action type validates a rule's `actionConfig` on every save
 * and every read back (`ACTION_CONFIG_BY_TYPE`); the stored configuration is
 * encrypted (`AutomationRule.actionConfigJson`) because a comment's text and a
 * notice's words live in it. The free text in a configuration (a notice's
 * words, a comment's body, a created item's title) is sanitised by the
 * usecase after the parse (`sanitizeActionConfig`).
 *
 * Copied from inflect-compliance `src/app-layer/schemas/automation.schemas.ts`
 * at 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1): the action configs
 * replaced by Islestone's five 5.1a actions (the webhook and the review step
 * are 5.1d's), every object `.strict()`, `z.enum` over string tuples rather
 * than the deprecated `z.nativeEnum`, the scope (`projectId`) added, the SLA
 * fields renamed `timeout*` (the map's rule 9).
 */
import { z } from 'zod';

import { SavedViewFiltersSchema } from '@/lib/schemas/saved-view';

import { FILTER_OPERATORS, type FilterGroup } from '../automation/filters';

const Id = z.string().trim().min(1).max(64);
const DateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date is YYYY-MM-DD.');

/** The five 5.1a action types (decision 612); the database enum is `AutomationActionType`. */
export const AUTOMATION_ACTION_TYPES = ['NOTIFY', 'CREATE_WORK_ITEM', 'SET_FIELD', 'ASSIGN', 'ADD_COMMENT'] as const;
export type AutomationActionTypeName = (typeof AUTOMATION_ACTION_TYPES)[number];

export const WORK_ITEM_PRIORITIES = ['NONE', 'URGENT', 'HIGH', 'MEDIUM', 'LOW'] as const;

/** A notice's words and a comment's body may name the item's key, title and state (decision 624). */
export const AUTOMATION_PLACEHOLDERS = ['{key}', '{title}', '{state}'] as const;

/** Decision 624: a notice's words, at most 280 characters. */
export const NOTICE_WORDS_MAX = 280;
export const COMMENT_BODY_MAX = 2_000;
export const CREATED_TITLE_MAX = 200;

// ─── Action configurations ───────────────────────────────────────────

/** Who a notice goes to, resolved at send time (decisions 79 and 624). */
export const NOTIFY_ROLES = ['ASSIGNEE', 'WAITING_ON', 'WATCHERS', 'CREATOR'] as const;

export const NotifyConfig = z
    .object({
        words: z.string().trim().min(1).max(NOTICE_WORDS_MAX),
        userIds: z.array(Id).max(50).default([]),
        recipientListIds: z.array(Id).max(10).default([]),
        roles: z.array(z.enum(NOTIFY_ROLES)).max(NOTIFY_ROLES.length).default([]),
    })
    .strict()
    .refine((c) => c.userIds.length + c.recipientListIds.length + c.roles.length > 0, 'A notice names at least one recipient.');

export const CreateWorkItemConfig = z
    .object({
        projectId: Id,
        templateId: Id.optional(),
        typeId: Id.optional(),
        /** Plain text; `{key}` and `{title}` name the event's item. */
        title: z.string().trim().min(1).max(CREATED_TITLE_MAX).optional(),
        stateId: Id.optional(),
        priority: z.enum(WORK_ITEM_PRIORITIES).optional(),
        assigneeId: Id.nullable().optional(),
        labelIds: z.array(Id).max(20).optional(),
        /** The new item's due date, so many days after the event day (date-only). */
        dueInDays: z.number().int().min(0).max(3650).optional(),
        /** Make the new item a sub-item of the event's item (same project only). */
        asSubItem: z.boolean().optional(),
    })
    .strict()
    .refine((c) => c.templateId !== undefined || (c.typeId !== undefined && c.title !== undefined), 'Name an item template, or a type and a title.');

const DateTarget = z
    .object({
        /** An absolute date, or `null` to clear. */
        date: DateOnly.nullable().optional(),
        /** Days after the event day (negative: before), date-only. */
        offsetDays: z.number().int().min(-3650).max(3650).optional(),
    })
    .strict()
    .refine((d) => (d.date !== undefined) !== (d.offsetDays !== undefined), 'Name a date or an offset, not both.');

/**
 * What Set field may change (the map's "Actions"). Never the estimate (a
 * person's judgement, ADR 0012 §1) or the answer (a person's act, decision
 * 114).
 */
export const SetFieldConfig = z.discriminatedUnion('field', [
    z.object({ field: z.literal('state'), stateId: Id }).strict(),
    z.object({ field: z.literal('priority'), priority: z.enum(WORK_ITEM_PRIORITIES) }).strict(),
    z.object({ field: z.literal('startDate'), value: DateTarget }).strict(),
    z.object({ field: z.literal('dueDate'), value: DateTarget }).strict(),
    z
        .object({ field: z.literal('labels'), add: z.array(Id).max(20).default([]), remove: z.array(Id).max(20).default([]) })
        .strict(),
    z.object({ field: z.literal('cycle'), cycleId: Id.nullable() }).strict(),
    z.object({ field: z.literal('milestone'), milestoneId: Id.nullable() }).strict(),
    z.object({ field: z.literal('goal'), goalId: Id.nullable() }).strict(),
    z.object({ field: z.literal('waitingOn'), userId: Id.nullable() }).strict(),
    z.object({ field: z.literal('customField'), fieldId: Id, value: z.unknown() }).strict(),
]);

export const ASSIGNEE_KINDS = ['member', 'creator', 'nobody'] as const;

export const AssignConfig = z
    .object({
        assignee: z.discriminatedUnion('kind', [
            z.object({ kind: z.literal('member'), userId: Id }).strict(),
            z.object({ kind: z.literal('creator') }).strict(),
            z.object({ kind: z.literal('nobody') }).strict(),
        ]),
    })
    .strict();

export const AddCommentConfig = z
    .object({
        /** Plain text through the item-text door with no mentions (the map's rule 3). */
        body: z.string().trim().min(1).max(COMMENT_BODY_MAX),
    })
    .strict();

export const ACTION_CONFIG_BY_TYPE = {
    NOTIFY: NotifyConfig,
    CREATE_WORK_ITEM: CreateWorkItemConfig,
    SET_FIELD: SetFieldConfig,
    ASSIGN: AssignConfig,
    ADD_COMMENT: AddCommentConfig,
} as const satisfies Record<AutomationActionTypeName, z.ZodType>;

export type NotifyActionConfig = z.infer<typeof NotifyConfig>;
export type CreateWorkItemActionConfig = z.infer<typeof CreateWorkItemConfig>;
export type SetFieldActionConfig = z.infer<typeof SetFieldConfig>;
export type AssignActionConfig = z.infer<typeof AssignConfig>;
export type AddCommentActionConfig = z.infer<typeof AddCommentConfig>;

export type AutomationActionConfig =
    | { actionType: 'NOTIFY'; config: NotifyActionConfig }
    | { actionType: 'CREATE_WORK_ITEM'; config: CreateWorkItemActionConfig }
    | { actionType: 'SET_FIELD'; config: SetFieldActionConfig }
    | { actionType: 'ASSIGN'; config: AssignActionConfig }
    | { actionType: 'ADD_COMMENT'; config: AddCommentActionConfig };

/** Parse a configuration against its action type; `null` when it does not parse. */
export function parseActionConfig(actionType: string, raw: unknown): AutomationActionConfig | null {
    switch (actionType) {
        case 'NOTIFY': {
            const r = NotifyConfig.safeParse(raw);
            return r.success ? { actionType, config: r.data } : null;
        }
        case 'CREATE_WORK_ITEM': {
            const r = CreateWorkItemConfig.safeParse(raw);
            return r.success ? { actionType, config: r.data } : null;
        }
        case 'SET_FIELD': {
            const r = SetFieldConfig.safeParse(raw);
            return r.success ? { actionType, config: r.data } : null;
        }
        case 'ASSIGN': {
            const r = AssignConfig.safeParse(raw);
            return r.success ? { actionType, config: r.data } : null;
        }
        case 'ADD_COMMENT': {
            const r = AddCommentConfig.safeParse(raw);
            return r.success ? { actionType, config: r.data } : null;
        }
        default:
            return null;
    }
}

// ─── The trigger filter (DSL) and the item conditions ────────────────

const FilterConditionSchema = z
    .object({
        field: z.string().trim().min(1).max(64),
        operator: z.enum(FILTER_OPERATORS),
        value: z.union([z.string().max(200), z.number(), z.boolean(), z.array(z.string().max(200)).max(100)]),
    })
    .strict();

/** At most three levels and 50 conditions a group (the builder's own bounds). */
function filterGroupSchema(depth: number): z.ZodType<FilterGroup> {
    const child = depth >= 3 ? FilterConditionSchema : z.union([FilterConditionSchema, z.lazy(() => filterGroupSchema(depth + 1))]);
    return z
        .object({
            logic: z.enum(['AND', 'OR']),
            conditions: z.array(child).max(50),
        })
        .strict() as unknown as z.ZodType<FilterGroup>;
}

export const TriggerFilterSchema = filterGroupSchema(1);

/** The item conditions (decision 619): the list's own filter grammar, a saved view's filter state. */
export const ItemConditionsSchema = SavedViewFiltersSchema;

// ─── Rules ───────────────────────────────────────────────────────────

const RuleName = z.string().trim().min(1).max(120);
const RuleDescription = z.string().trim().max(1000);

/** A person may save a rule as Draft, On or Off; Archived is the delete, and a hold is the system's (decision 623). */
export const SAVABLE_RULE_STATUSES = ['DRAFT', 'ENABLED', 'DISABLED'] as const;

export const CreateAutomationRuleSchema = z
    .object({
        name: RuleName,
        description: RuleDescription.nullable().optional(),
        projectId: Id.nullable().optional(),
        triggerEvent: z.string().trim().min(1).max(64),
        triggerFilter: TriggerFilterSchema.nullable().optional(),
        conditions: ItemConditionsSchema.nullable().optional(),
        actionType: z.enum(AUTOMATION_ACTION_TYPES),
        actionConfig: z.unknown(),
        nextRuleId: Id.nullable().optional(),
        elseRuleId: Id.nullable().optional(),
        nextRuleDelayMinutes: z.number().int().min(0).max(10_080).optional(),
        timeoutMinutes: z.number().int().min(1).max(1440).nullable().optional(),
        priority: z.number().int().min(-1000).max(1000).optional(),
        status: z.enum(SAVABLE_RULE_STATUSES).optional(),
    })
    .strict();
export type CreateAutomationRuleInput = z.infer<typeof CreateAutomationRuleSchema>;

/**
 * A change names what it changes; the scope (`projectId`) is fixed at create
 * (a rule moved to another project would carry its configuration's ids with
 * it). `takeOffHold: true` with `status: 'ENABLED'` turns a held rule on
 * again (decision 623).
 */
export const UpdateAutomationRuleSchema = z
    .object({
        name: RuleName.optional(),
        description: RuleDescription.nullable().optional(),
        triggerEvent: z.string().trim().min(1).max(64).optional(),
        triggerFilter: TriggerFilterSchema.nullable().optional(),
        conditions: ItemConditionsSchema.nullable().optional(),
        actionType: z.enum(AUTOMATION_ACTION_TYPES).optional(),
        actionConfig: z.unknown().optional(),
        nextRuleId: Id.nullable().optional(),
        elseRuleId: Id.nullable().optional(),
        nextRuleDelayMinutes: z.number().int().min(0).max(10_080).optional(),
        timeoutMinutes: z.number().int().min(1).max(1440).nullable().optional(),
        priority: z.number().int().min(-1000).max(1000).optional(),
        status: z.enum(SAVABLE_RULE_STATUSES).optional(),
    })
    .strict()
    .refine((u) => Object.keys(u).length > 0, 'Name at least one change.');
export type UpdateAutomationRuleInput = z.infer<typeof UpdateAutomationRuleSchema>;

export const AutomationRuleListQuerySchema = z
    .object({
        status: z.enum(['DRAFT', 'ENABLED', 'DISABLED', 'ARCHIVED']).optional(),
        projectId: Id.optional(),
        triggerEvent: z.string().max(64).optional(),
        held: z.enum(['true', 'false']).optional(),
    })
    .strict();

// ─── Executions ──────────────────────────────────────────────────────

export const AUTOMATION_EXECUTION_STATUSES = ['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED', 'TIMED_OUT'] as const;

export const AutomationExecutionListQuerySchema = z
    .object({
        ruleId: Id.optional(),
        status: z.enum(AUTOMATION_EXECUTION_STATUSES).optional(),
        rootExecutionId: Id.optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
        cursor: z.string().max(200).optional(),
    })
    .strict();

/** The one change a person makes to an execution: cancel one not yet finished (the map's rule 11). */
export const CancelAutomationExecutionSchema = z.object({ status: z.literal('CANCELLED') }).strict();

/** "Run again" (decision 623): one earlier execution's event, for its rule. */
export const RetriggerAutomationRuleSchema = z.object({ executionId: Id }).strict();

// ─── Execution limits (decision 622) ─────────────────────────────────

export const AUTOMATION_WORKSPACE_HOURLY_LIMIT = 5_000;
export const AUTOMATION_RULE_HOURLY_LIMIT = 500;
/** The limits while a workspace has saved none (decision 622). */
export const AUTOMATION_DEFAULT_LIMITS = { workspaceHourlyLimit: AUTOMATION_WORKSPACE_HOURLY_LIMIT, ruleHourlyLimit: AUTOMATION_RULE_HOURLY_LIMIT } as const;

export const AutomationSettingsSchema = z
    .object({
        workspaceHourlyLimit: z.number().int().min(1).max(AUTOMATION_WORKSPACE_HOURLY_LIMIT),
        ruleHourlyLimit: z.number().int().min(1).max(AUTOMATION_RULE_HOURLY_LIMIT),
    })
    .strict();
