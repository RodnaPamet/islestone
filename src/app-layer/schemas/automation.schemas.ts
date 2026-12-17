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
 * replaced by Islestone's five 5.1a actions and 5.1d's webhook and review
 * step, every object `.strict()`, `z.enum` over string tuples rather
 * than the deprecated `z.nativeEnum`, the scope (`projectId`) added, the SLA
 * fields renamed `timeout*` (the map's rule 9).
 */
import { z } from 'zod';

import { SavedViewFiltersSchema } from '@/lib/schemas/saved-view';
import { ScheduleConfigSchema } from '@/lib/automation/schedule';

import {
    ACTION_CONFIG_BY_TYPE,
    ASSIGNEE_KINDS,
    AUTOMATION_ACTION_TYPES,
    AUTOMATION_PLACEHOLDERS,
    AddCommentConfig,
    AddReviewStepConfig,
    AssignConfig,
    COMMENT_BODY_MAX,
    CREATED_TITLE_MAX,
    CreateWorkItemConfig,
    NOTICE_WORDS_MAX,
    NOTIFY_ROLES,
    NotifyConfig,
    SetFieldConfig,
    WORK_ITEM_PRIORITIES,
    WebhookConfig,
    parseActionConfig,
} from '@/lib/automation/action-config';

import { FILTER_OPERATORS, type FilterGroup } from '../automation/filters';


export {
    ACTION_CONFIG_BY_TYPE,
    ASSIGNEE_KINDS,
    AUTOMATION_ACTION_TYPES,
    AUTOMATION_PLACEHOLDERS,
    AddCommentConfig,
    AddReviewStepConfig,
    AssignConfig,
    COMMENT_BODY_MAX,
    CREATED_TITLE_MAX,
    CreateWorkItemConfig,
    NOTICE_WORDS_MAX,
    NOTIFY_ROLES,
    NotifyConfig,
    SetFieldConfig,
    WORK_ITEM_PRIORITIES,
    WebhookConfig,
    parseActionConfig,
};
export type {
    AddCommentActionConfig,
    AddReviewStepActionConfig,
    AssignActionConfig,
    AutomationActionConfig,
    AutomationActionTypeName,
    CreateWorkItemActionConfig,
    NotifyActionConfig,
    SetFieldActionConfig,
    WebhookActionConfig,
} from '@/lib/automation/action-config';

const Id = z.string().trim().min(1).max(64);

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
        /** 5.1d: a date trigger's offset or a recurring schedule, for those triggers only (decision 620). */
        scheduleConfig: ScheduleConfigSchema.nullable().optional(),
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
        scheduleConfig: ScheduleConfigSchema.nullable().optional(),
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
/**
 * "Run again" names an earlier execution of the rule (decision 623); "Run
 * now" (5.1b) names a work item the rule runs on, its trigger filter set
 * aside and its conditions applied. Exactly one.
 */
export const RetriggerAutomationRuleSchema = z.union([z.object({ executionId: Id }).strict(), z.object({ workItemId: Id }).strict()]);
export type RetriggerAutomationRuleInput = z.infer<typeof RetriggerAutomationRuleSchema>;

/** "Test" (5.1b): the rule over a chosen item or an earlier execution's event, writing nothing. */
export const DryRunAutomationRuleSchema = z
    .object({ workItemId: Id.optional(), executionId: Id.optional() })
    .strict()
    .refine((v) => !(v.workItemId && v.executionId), { message: 'Name an item or an execution, not both.' });
export type DryRunAutomationRuleInput = z.infer<typeof DryRunAutomationRuleSchema>;

/** The Analytics tab's window (5.1b). */
export const AutomationAnalyticsQuerySchema = z.object({ days: z.coerce.number().int().refine((d) => d === 7 || d === 30 || d === 90, 'days must be 7, 30 or 90').default(30) }).strict();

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
