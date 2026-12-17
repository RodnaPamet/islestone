/**
 * Typed automation event contracts (sub-phase 5.1a; docs/porting/maps/5.1.md,
 * "The event contract").
 *
 * Where `events.ts` is the STRING catalogue, this file is the SHAPE
 * catalogue: one `data` payload per event. Producers get compile-time
 * guarantees: emitting `WORK_ITEM_ASSIGNED` with the wrong `data` is a type
 * error, not a silently non-firing rule later.
 *
 * Every payload holds ids, enum values, field NAMES and counts only (the
 * map's rule 6): never a title, a description, a comment's or a remark's
 * text or a field's value. The executions table keeps the payload, and a
 * condition that needs a value reads the item as it is now (decision 619).
 *
 * Every payload names the project the event is about (`projectId`, `null`
 * for a workspace page or a team's cycle), so a project rule hears only its
 * project's events (decision 616).
 *
 * Copied from inflect-compliance `src/app-layer/automation/event-contracts.ts`
 * at 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1): the metadata, the
 * discriminated union, the compile-time catalogue check, `EmitAutomationEvent`
 * and `isEvent` kept; every data interface replaced by Islestone's events.
 */
import type { WorkflowStateCategory, WorkItemPriority } from '@prisma/client';

import type { ActorType } from '@/lib/audit/types';

import type { AutomationEventName } from './events';

/**
 * Metadata every event carries. The bus stamps `tenantId`, the actor and
 * `emittedAt` from the request context; a producer never sets them, so an
 * event cannot be forged into another workspace.
 */
export interface AutomationEventMetadata {
    tenantId: string;
    entityType: string;
    entityId: string;
    actorUserId: string | null;
    actorType: ActorType | null;
    emittedAt: Date;
    /** The dispatcher's idempotency key with the rule id (the map's rule 5: a version, a day, an id). */
    stableKey: string;
}

/** What every work item's event says about where it is. */
export interface WorkItemEventBase {
    projectId: string;
    teamId: string;
    /** The item's version after the change (or at the event). */
    version: number;
}

export interface WorkItemCreatedData extends WorkItemEventBase {
    typeId: string;
    stateId: string;
    stateCategory: WorkflowStateCategory;
    priority: WorkItemPriority;
    assigneeId: string | null;
    parentId: string | null;
}

export interface WorkItemUpdatedData extends WorkItemEventBase {
    /** The field NAMES the edit changed; never their values. */
    changed: string[];
}

export interface WorkItemStateChangedData extends WorkItemEventBase {
    fromStateId: string;
    toStateId: string;
    fromCategory: WorkflowStateCategory;
    toCategory: WorkflowStateCategory;
}

export interface WorkItemAssignedData extends WorkItemEventBase {
    fromAssigneeId: string | null;
    toAssigneeId: string | null;
}

export interface WorkItemWaitingOnChangedData extends WorkItemEventBase {
    fromUserId: string | null;
    toUserId: string | null;
}

export interface WorkItemLabelsChangedData extends WorkItemEventBase {
    added: string[];
    removed: string[];
}

export interface WorkItemFieldChangedData extends WorkItemEventBase {
    /** The custom field; never its value. */
    fieldId: string;
}

export interface WorkItemCycleChangedData extends WorkItemEventBase {
    fromCycleId: string | null;
    toCycleId: string | null;
}

export interface WorkItemMilestoneChangedData extends WorkItemEventBase {
    fromMilestoneId: string | null;
    toMilestoneId: string | null;
}

export interface WorkItemGoalChangedData extends WorkItemEventBase {
    fromGoalId: string | null;
    toGoalId: string | null;
}

export interface WorkItemEstimateChangedData extends WorkItemEventBase {
    unit: 'POINTS' | 'HOURS';
}

export interface WorkItemRelationChangedData extends WorkItemEventBase {
    relationType: string;
    otherItemId: string;
}

export interface WorkItemMovedData extends WorkItemEventBase {
    fromProjectId: string;
    toProjectId: string;
}

export interface WorkItemDeletedData extends WorkItemEventBase {
    deletionId: string;
}

export interface WorkItemRestoredData extends WorkItemEventBase {
    deletionId: string;
}

/** An item comment (never its text): the comment is the entity. */
export interface CommentAddedData {
    projectId: string;
    workItemId: string;
    authorUserId: string;
}

/** A review round sent, completed or returned (2.8a): the round is the entity. */
export interface ReviewRoundEventData {
    projectId: string;
    workItemId: string;
    roundNumber: number;
}

/** A team's cycle closed by the rollover (2.5a): no project, so only a workspace rule hears it. */
export interface CycleCompletedData {
    projectId: null;
    teamId: string;
}

/**
 * An intake request arrived or was decided (sub-phase 2.6a; 5.1 defines the
 * contract "for … intake"). Ids and codes only: never a title, text or name.
 */
export interface IntakeRequestEventData {
    projectId: string;
    channel: 'INTERNAL_FORM' | 'PUBLIC_FORM' | 'EMAIL';
    status: 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'MERGED';
    formId: string | null;
    workItemId: string | null;
    declineReason: string | null;
}

/** A checklist record's events (4.5b; decision 618): the record is the entity. */
export interface ChecklistRecordEventBase {
    projectId: string;
    checklistId: string;
    /** The item the record is against, if any: the item conditions and actions apply to it. */
    workItemId: string | null;
}

export interface ChecklistRecordStartedData extends ChecklistRecordEventBase {
    versionNumber: number;
}

export interface CheckResultRecordedData extends ChecklistRecordEventBase {
    checkKey: string;
    result: 'PASSED' | 'FAILED' | 'NOT_APPLICABLE';
}

export interface ChecklistSectionSignedData extends ChecklistRecordEventBase {
    sectionKey: string;
    signerUserId: string;
}

export interface ChecklistRecordMovedData extends ChecklistRecordEventBase {
    fromVersionNumber: number;
    toVersionNumber: number;
}

export type ChecklistRecordClosedData = ChecklistRecordEventBase;

/** A page's events (4.1; decisions 618 and 634): the page is the entity; `projectId` null for a workspace page. */
export interface PageEventBase {
    projectId: string | null;
    kind: 'TEXT' | 'CANVAS';
}

export interface PageCreatedData extends PageEventBase {
    parentId: string | null;
}

export interface PageMovedData extends PageEventBase {
    parentId: string | null;
    fromProjectId: string | null;
}

export type PageChangedData = PageEventBase;

export interface PageEditedData extends PageEventBase {
    /** The person the edit was attributed to (decision 634). */
    editorUserId: string;
}

export interface PageCommentAddedData extends PageEventBase {
    commentId: string;
    authorUserId: string;
}

// ─── The sweeps' events (5.1d; decision 620) ─────────────────────────

/**
 * Common to the date triggers: the entity's own date (`YYYY-MM-DD`), the
 * rule's offset from it in days (negative: before), and the day the rule
 * fired for (the date plus the offset). Emitted for one rule only.
 */
export interface DateTriggerData {
    date: string;
    offsetDays: number;
    fireDay: string;
}

export interface WorkItemDueData extends WorkItemEventBase, DateTriggerData {}

/** A cycle's start (its `startsOn`); a team's cycle names no project. */
export interface CycleStartedData extends DateTriggerData {
    projectId: null;
    teamId: string;
}

/** A milestone's due date. */
export interface MilestoneDueData extends DateTriggerData {
    projectId: string;
}

/**
 * A recurring rule's fire (decision 633: no item): the rule's project (`null`
 * for a workspace rule) and the scheduled instant it fired for (ISO).
 */
export interface RuleScheduleFiredData {
    projectId: string | null;
    scheduledFor: string;
}

/** Every event's payload, by name. */
export interface AutomationEventDataMap {
    WORK_ITEM_CREATED: WorkItemCreatedData;
    WORK_ITEM_UPDATED: WorkItemUpdatedData;
    WORK_ITEM_STATE_CHANGED: WorkItemStateChangedData;
    WORK_ITEM_ASSIGNED: WorkItemAssignedData;
    WORK_ITEM_WAITING_ON_CHANGED: WorkItemWaitingOnChangedData;
    WORK_ITEM_LABELS_CHANGED: WorkItemLabelsChangedData;
    WORK_ITEM_FIELD_CHANGED: WorkItemFieldChangedData;
    WORK_ITEM_CYCLE_CHANGED: WorkItemCycleChangedData;
    WORK_ITEM_MILESTONE_CHANGED: WorkItemMilestoneChangedData;
    WORK_ITEM_GOAL_CHANGED: WorkItemGoalChangedData;
    WORK_ITEM_ESTIMATE_CHANGED: WorkItemEstimateChangedData;
    WORK_ITEM_RELATION_ADDED: WorkItemRelationChangedData;
    WORK_ITEM_RELATION_REMOVED: WorkItemRelationChangedData;
    WORK_ITEM_MOVED: WorkItemMovedData;
    WORK_ITEM_DELETED: WorkItemDeletedData;
    WORK_ITEM_RESTORED: WorkItemRestoredData;
    COMMENT_ADDED: CommentAddedData;
    REVIEW_ROUND_SENT: ReviewRoundEventData;
    REVIEW_ROUND_COMPLETED: ReviewRoundEventData;
    REVIEW_ROUND_RETURNED: ReviewRoundEventData;
    CYCLE_COMPLETED: CycleCompletedData;
    INTAKE_REQUEST_RECEIVED: IntakeRequestEventData;
    INTAKE_REQUEST_DECIDED: IntakeRequestEventData;
    CHECKLIST_RECORD_STARTED: ChecklistRecordStartedData;
    CHECK_RESULT_RECORDED: CheckResultRecordedData;
    CHECKLIST_SECTION_SIGNED: ChecklistSectionSignedData;
    CHECKLIST_RECORD_MOVED: ChecklistRecordMovedData;
    CHECKLIST_RECORD_COMPLETED: ChecklistRecordClosedData;
    CHECKLIST_RECORD_CANCELLED: ChecklistRecordClosedData;
    PAGE_CREATED: PageCreatedData;
    PAGE_RENAMED: PageChangedData;
    PAGE_MOVED: PageMovedData;
    PAGE_DELETED: PageChangedData;
    PAGE_RESTORED: PageChangedData;
    PAGE_EDITED: PageEditedData;
    PAGE_COMMENT_ADDED: PageCommentAddedData;
    WORK_ITEM_DUE: WorkItemDueData;
    CYCLE_STARTED: CycleStartedData;
    MILESTONE_DUE: MilestoneDueData;
    RULE_SCHEDULE_FIRED: RuleScheduleFiredData;
}

// Compile-time assertion: the shape catalogue names exactly the string
// catalogue. A new catalogue entry without a contract, or a contract without
// an entry, is a TypeScript error here.
type _MissingContract = Exclude<AutomationEventName, keyof AutomationEventDataMap>;
type _MissingEntry = Exclude<keyof AutomationEventDataMap, AutomationEventName>;
const _catalogueCheck: [_MissingContract, _MissingEntry] extends [never, never] ? true : false = true;

/**
 * Where the cascade an event belongs to stands (decision 621): stamped into
 * `data.__automationChain` by the bus from `ctx.automation`, absent for every
 * event no rule caused.
 */
export interface AutomationChainMark {
    rootExecutionId: string;
    sourceExecutionId: string;
    /** The depth the executions this event starts run at. */
    depth: number;
}

/** One event as the bus hands it on. */
export type AutomationDomainEvent = {
    [E in AutomationEventName]: AutomationEventMetadata & { event: E; data: AutomationEventDataMap[E] & { __automationChain?: AutomationChainMark } };
}[AutomationEventName];

/**
 * What a usecase hands to the bus: the event less what the bus stamps.
 * `actorUserId` may be given (the actor an emit names when it is not the
 * caller); it defaults to `ctx.userId`.
 */
export type EmitAutomationEvent = {
    [E in AutomationEventName]: {
        event: E;
        entityType: string;
        entityId: string;
        stableKey: string;
        actorUserId?: string;
        data: AutomationEventDataMap[E];
    };
}[AutomationEventName];

/**
 * The stub's name for the emit input, kept so the seven call sites written
 * before 5.1 compile unchanged.
 */
export type AutomationEventInput = EmitAutomationEvent;

/** Narrow an event to a named variant. */
export function isEvent<E extends AutomationEventName>(evt: AutomationDomainEvent, name: E): evt is Extract<AutomationDomainEvent, { event: E }> {
    return evt.event === name;
}

/** The chain mark an event carries, if a rule caused it. */
export function chainMarkOf(data: unknown): AutomationChainMark | null {
    if (!data || typeof data !== 'object') return null;
    const mark = (data as { __automationChain?: unknown }).__automationChain;
    if (!mark || typeof mark !== 'object') return null;
    const m = mark as Record<string, unknown>;
    if (typeof m.rootExecutionId !== 'string' || typeof m.sourceExecutionId !== 'string' || typeof m.depth !== 'number' || !Number.isInteger(m.depth) || m.depth < 0) {
        return null;
    }
    return { rootExecutionId: m.rootExecutionId, sourceExecutionId: m.sourceExecutionId, depth: m.depth };
}
