/**
 * The automation actions' configurations (sub-phase 5.1a, moved out of
 * `src/app-layer/schemas/automation.schemas.ts` in 5.1b): the action types,
 * their bounds and one schema each, and `parseActionConfig`. Client-safe and
 * apart from the rule and filter schemas, so the builder reads a stored
 * configuration with the server's own parser without bringing the rest of
 * the automation schemas (and the parts of zod only they use) into every
 * page's first load. `automation.schemas.ts` re-exports every name.
 *
 * Copied from inflect-compliance `src/app-layer/schemas/automation.schemas.ts`
 * at 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1), as that file is.
 */
import { z } from 'zod';
import { REVIEW_LIMITS } from '@/app-layer/domain/review-limits';

const Id = z.string().trim().min(1).max(64);
const DateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date is YYYY-MM-DD.');

/**
 * The action types (decision 612): 5.1a's five, then 5.1d's "Add review step"
 * (decision 627) and "Call webhook" (decision 659). The database enum is
 * `AutomationActionType`.
 */
export const AUTOMATION_ACTION_TYPES = ['NOTIFY', 'CREATE_WORK_ITEM', 'SET_FIELD', 'ASSIGN', 'ADD_COMMENT', 'ADD_REVIEW_STEP', 'WEBHOOK'] as const;
export type AutomationActionTypeName = (typeof AUTOMATION_ACTION_TYPES)[number];

export const WORK_ITEM_PRIORITIES = ['NONE', 'URGENT', 'HIGH', 'MEDIUM', 'LOW'] as const;

/** A notice's words and a comment's body may name the item's key, title and state (decision 624). */
export const AUTOMATION_PLACEHOLDERS = ['{key}', '{title}', '{state}'] as const;

/** Decision 624: a notice's words, at most 280 characters. */
export const NOTICE_WORDS_MAX = 280;
export const COMMENT_BODY_MAX = 2_000;
export const CREATED_TITLE_MAX = 200;

// ─── Action configurations ───────────────────────────────────────────

/** 5.4b (C13): a notice posts to at most this many chat channels. */
export const NOTIFY_CHAT_CHANNELS_MAX = 5;

/** Who a notice goes to, resolved at send time (decisions 79 and 624). */
export const NOTIFY_ROLES = ['ASSIGNEE', 'WAITING_ON', 'WATCHERS', 'CREATOR'] as const;

export const NotifyConfig = z
    .object({
        words: z.string().trim().min(1).max(NOTICE_WORDS_MAX),
        userIds: z.array(Id).max(50).default([]),
        recipientListIds: z.array(Id).max(10).default([]),
        roles: z.array(z.enum(NOTIFY_ROLES)).max(NOTIFY_ROLES.length).default([]),
        // 5.4b (C13): the chat channels the notice is also posted to, at most five, each once.
        chatChannelIds: z.array(Id).max(NOTIFY_CHAT_CHANNELS_MAX).default([]),
    })
    .strict()
    .refine((c) => new Set(c.chatChannelIds).size === c.chatChannelIds.length, 'A chat channel is named once.')
    .refine((c) => c.userIds.length + c.recipientListIds.length + c.roles.length + c.chatChannelIds.length > 0, 'A notice names at least one recipient or chat channel.');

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

/**
 * "Add review step" (decision 627): one step appended to the item's steps not
 * yet opened, its reviewers members or recipient lists (2.8a's step input,
 * one step), all or any, due so many working days after it opens.
 */
export const REVIEW_STEP_MODES = ['ALL', 'ANY'] as const;

export const AddReviewStepConfig = z
    .object({
        name: z.string().trim().min(1).max(REVIEW_LIMITS.stepNameMax),
        mode: z.enum(REVIEW_STEP_MODES),
        dueInWorkingDays: z.number().int().min(REVIEW_LIMITS.minDueInWorkingDays).max(REVIEW_LIMITS.maxDueInWorkingDays),
        memberIds: z.array(Id).max(REVIEW_LIMITS.maxMembersPerStep).default([]),
        recipientListIds: z.array(Id).max(REVIEW_LIMITS.maxListsPerStep).default([]),
    })
    .strict()
    .refine((c) => c.memberIds.length + c.recipientListIds.length > 0, 'A step names at least one reviewer or recipient list.');

/**
 * "Call webhook" (decision 659): the webhook configured in Settings → Webhooks
 * the rule's delivery goes to, on 5.2c's engine. No URL or secret of its own.
 */
export const WebhookConfig = z.object({ webhookId: Id }).strict();

export const ACTION_CONFIG_BY_TYPE = {
    NOTIFY: NotifyConfig,
    CREATE_WORK_ITEM: CreateWorkItemConfig,
    SET_FIELD: SetFieldConfig,
    ASSIGN: AssignConfig,
    ADD_COMMENT: AddCommentConfig,
    ADD_REVIEW_STEP: AddReviewStepConfig,
    WEBHOOK: WebhookConfig,
} as const satisfies Record<AutomationActionTypeName, z.ZodType>;

export type NotifyActionConfig = z.infer<typeof NotifyConfig>;
export type CreateWorkItemActionConfig = z.infer<typeof CreateWorkItemConfig>;
export type SetFieldActionConfig = z.infer<typeof SetFieldConfig>;
export type AssignActionConfig = z.infer<typeof AssignConfig>;
export type AddCommentActionConfig = z.infer<typeof AddCommentConfig>;
export type AddReviewStepActionConfig = z.infer<typeof AddReviewStepConfig>;
export type WebhookActionConfig = z.infer<typeof WebhookConfig>;

export type AutomationActionConfig =
    | { actionType: 'NOTIFY'; config: NotifyActionConfig }
    | { actionType: 'CREATE_WORK_ITEM'; config: CreateWorkItemActionConfig }
    | { actionType: 'SET_FIELD'; config: SetFieldActionConfig }
    | { actionType: 'ASSIGN'; config: AssignActionConfig }
    | { actionType: 'ADD_COMMENT'; config: AddCommentActionConfig }
    | { actionType: 'ADD_REVIEW_STEP'; config: AddReviewStepActionConfig }
    | { actionType: 'WEBHOOK'; config: WebhookActionConfig };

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
        case 'ADD_REVIEW_STEP': {
            const r = AddReviewStepConfig.safeParse(raw);
            return r.success ? { actionType, config: r.data } : null;
        }
        case 'WEBHOOK': {
            const r = WebhookConfig.safeParse(raw);
            return r.success ? { actionType, config: r.data } : null;
        }
        default:
            return null;
    }
}
