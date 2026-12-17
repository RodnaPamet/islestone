/**
 * The automation event catalogue (sub-phase 5.1a; docs/porting/maps/5.1.md,
 * "The event contract"; owner decisions 612, 618 and 634).
 *
 * The STRING catalogue: every event a rule may wait for, the entity it names
 * and where its work item is, if it has one. `event-contracts.ts` is the
 * SHAPE catalogue (one data payload per event); a compile-time check there
 * holds the two equal, and `tests/guards/automation-event-catalog-coherence.test.ts`
 * holds this list to the emitters in both directions: every emitted name is
 * here, and every name here has an emitter or is reserved.
 *
 * Must stay free of imports: client code (5.1b's builder and its labels)
 * reads it.
 *
 * Copied from inflect-compliance `src/app-layer/automation/events.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1): `AutomationEventName`,
 * `AUTOMATION_EVENT_NAMES` and `isKnownAutomationEvent` kept; the compliance
 * catalogue replaced by Islestone's events; the item source and the reserved
 * names added.
 */

/**
 * Where an event's work item is, for the item conditions and the item
 * actions (decision 618): the event's own entity (`entity`), the item a
 * comment, review round or checklist record is on (`workItemId` in `data`,
 * which may be `null` for a checklist record against no item), or none.
 */
export type AutomationEventItemSource = 'entity' | 'workItemId' | 'none';

export interface AutomationEventSpec {
    /** The `entityType` the event names. */
    entityType: 'WorkItem' | 'Comment' | 'WorkItemReviewRound' | 'Cycle' | 'Milestone' | 'IntakeRequest' | 'ChecklistRecord' | 'Page' | 'AutomationRule';
    item: AutomationEventItemSource;
}

export const AUTOMATION_EVENTS = {
    WORK_ITEM_CREATED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_UPDATED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_STATE_CHANGED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_ASSIGNED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_WAITING_ON_CHANGED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_LABELS_CHANGED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_FIELD_CHANGED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_CYCLE_CHANGED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_MILESTONE_CHANGED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_GOAL_CHANGED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_ESTIMATE_CHANGED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_RELATION_ADDED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_RELATION_REMOVED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_MOVED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_DELETED: { entityType: 'WorkItem', item: 'entity' },
    WORK_ITEM_RESTORED: { entityType: 'WorkItem', item: 'entity' },
    COMMENT_ADDED: { entityType: 'Comment', item: 'workItemId' },
    REVIEW_ROUND_SENT: { entityType: 'WorkItemReviewRound', item: 'workItemId' },
    REVIEW_ROUND_COMPLETED: { entityType: 'WorkItemReviewRound', item: 'workItemId' },
    REVIEW_ROUND_RETURNED: { entityType: 'WorkItemReviewRound', item: 'workItemId' },
    CYCLE_COMPLETED: { entityType: 'Cycle', item: 'none' },
    INTAKE_REQUEST_RECEIVED: { entityType: 'IntakeRequest', item: 'none' },
    INTAKE_REQUEST_DECIDED: { entityType: 'IntakeRequest', item: 'none' },
    CHECKLIST_RECORD_STARTED: { entityType: 'ChecklistRecord', item: 'workItemId' },
    CHECK_RESULT_RECORDED: { entityType: 'ChecklistRecord', item: 'workItemId' },
    CHECKLIST_SECTION_SIGNED: { entityType: 'ChecklistRecord', item: 'workItemId' },
    CHECKLIST_RECORD_MOVED: { entityType: 'ChecklistRecord', item: 'workItemId' },
    CHECKLIST_RECORD_COMPLETED: { entityType: 'ChecklistRecord', item: 'workItemId' },
    CHECKLIST_RECORD_CANCELLED: { entityType: 'ChecklistRecord', item: 'workItemId' },
    PAGE_CREATED: { entityType: 'Page', item: 'none' },
    PAGE_RENAMED: { entityType: 'Page', item: 'none' },
    PAGE_MOVED: { entityType: 'Page', item: 'none' },
    PAGE_DELETED: { entityType: 'Page', item: 'none' },
    PAGE_RESTORED: { entityType: 'Page', item: 'none' },
    PAGE_EDITED: { entityType: 'Page', item: 'none' },
    PAGE_COMMENT_ADDED: { entityType: 'Page', item: 'none' },
    // 5.1d (decision 620): the daily date sweep's three date triggers and the
    // recurring sweep's fire. Each is emitted for ONE rule (its own offset or
    // schedule), never broadcast: `emitScheduledRuleEvent` in the sweeps.
    WORK_ITEM_DUE: { entityType: 'WorkItem', item: 'entity' },
    CYCLE_STARTED: { entityType: 'Cycle', item: 'none' },
    MILESTONE_DUE: { entityType: 'Milestone', item: 'none' },
    // Decision 633: a recurring fire carries no item.
    RULE_SCHEDULE_FIRED: { entityType: 'AutomationRule', item: 'none' },
} as const satisfies Record<string, AutomationEventSpec>;

export type AutomationEventName = keyof typeof AUTOMATION_EVENTS;

export const AUTOMATION_EVENT_NAMES = Object.keys(AUTOMATION_EVENTS) as AutomationEventName[];

/**
 * Contract-only names: in the vocabulary, emitted by a later part, and never
 * accepted as a rule's trigger until then (`isKnownAutomationEvent` refuses
 * them; the save answers `TRIGGER_RESERVED`). Source control is 5.3's. (The
 * date triggers and recurring rules, reserved for 5.1d, moved into the
 * catalogue with their sweeps; 5.4's `CHAT_MESSAGE_RECEIVED` was removed by
 * decision 713: Islestone reads no channel, so no rule fires on a chat
 * message.)
 */
export const RESERVED_AUTOMATION_EVENTS: Readonly<Record<string, '5.3'>> = {
    PULL_REQUEST_OPENED: '5.3',
    PULL_REQUEST_MERGED: '5.3',
    BRANCH_LINKED: '5.3',
};

export function isKnownAutomationEvent(name: string): name is AutomationEventName {
    return Object.prototype.hasOwnProperty.call(AUTOMATION_EVENTS, name);
}

export function isReservedAutomationEvent(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(RESERVED_AUTOMATION_EVENTS, name);
}

/**
 * The events emitted for ONE rule (5.1d, decision 620): a date trigger fires
 * at each rule's own offset and a recurring rule on its own schedule, so the
 * sweeps dispatch them to that rule alone (`targetRuleId`). They are never a
 * broadcast: no webhook listens to them (`src/lib/webhooks/events.ts`), and a
 * rule on one is never a Next or Otherwise rule's target.
 */
export const RULE_SCOPED_AUTOMATION_EVENTS = ['WORK_ITEM_DUE', 'CYCLE_STARTED', 'MILESTONE_DUE', 'RULE_SCHEDULE_FIRED'] as const satisfies readonly AutomationEventName[];
export type RuleScopedAutomationEventName = (typeof RULE_SCOPED_AUTOMATION_EVENTS)[number];

export function isRuleScopedAutomationEvent(name: string): name is RuleScopedAutomationEventName {
    return (RULE_SCOPED_AUTOMATION_EVENTS as readonly string[]).includes(name);
}

/** Does a rule on this event have a work item to test and act on (decision 618)? */
export function eventHasItem(name: AutomationEventName): boolean {
    return AUTOMATION_EVENTS[name].item !== 'none';
}
