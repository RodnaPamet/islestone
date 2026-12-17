/**
 * What a webhook may listen to, in the names a receiver reads (sub-phase
 * 5.2c; docs/porting/maps/5.2.md, "Events" and "Shapes"; ADR 0006 rule 2).
 *
 * A webhook listens to 5.1a's catalogue events (`events.ts`); it stores the
 * catalogue's names, and every delivery's `type` is the event's public name,
 * a dotted UI word (`WORK_ITEM_STATE_CHANGED` → `work_item.status_changed`:
 * a workflow state is a status in public). The table is exhaustive over the
 * catalogue (a new event fails the type check until it is named here), and
 * reserved names (5.3, 5.4) are not in it, so no webhook may choose one until
 * its part emits it.
 *
 * 5.1d's date triggers and recurring fire are named too, but no webhook may
 * listen to them: each is emitted for one rule (`RULE_SCOPED_AUTOMATION_EVENTS`),
 * never broadcast, so a webhook hears one only through that rule's "Call
 * webhook" (decision 659), whose delivery carries the event's public name.
 *
 * `webhook.test` is "Send test"'s event: never chosen, never emitted by the
 * bus. (The map first called it `ping`; "Ping" is in ADR 0006's never-list.)
 *
 * Client-safe (the Settings form groups the events by entity): it imports
 * only the import-free catalogue. Written fresh for Islestone.
 */
import { AUTOMATION_EVENT_NAMES, isRuleScopedAutomationEvent, type AutomationEventName, type RuleScopedAutomationEventName } from '@/app-layer/automation/events';

/** The catalogue events a webhook may listen to: every one but the rule-scoped events of 5.1d. */
export type WebhookEventName = Exclude<AutomationEventName, RuleScopedAutomationEventName>;

export const WEBHOOK_PUBLIC_EVENT_NAMES: Readonly<Record<AutomationEventName, string>> = {
    WORK_ITEM_CREATED: 'work_item.created',
    WORK_ITEM_UPDATED: 'work_item.updated',
    WORK_ITEM_STATE_CHANGED: 'work_item.status_changed',
    WORK_ITEM_ASSIGNED: 'work_item.assigned',
    WORK_ITEM_WAITING_ON_CHANGED: 'work_item.waiting_on_changed',
    WORK_ITEM_LABELS_CHANGED: 'work_item.labels_changed',
    WORK_ITEM_FIELD_CHANGED: 'work_item.custom_field_changed',
    WORK_ITEM_CYCLE_CHANGED: 'work_item.cycle_changed',
    WORK_ITEM_MILESTONE_CHANGED: 'work_item.milestone_changed',
    WORK_ITEM_GOAL_CHANGED: 'work_item.goal_changed',
    WORK_ITEM_ESTIMATE_CHANGED: 'work_item.estimate_changed',
    WORK_ITEM_RELATION_ADDED: 'work_item.relation_added',
    WORK_ITEM_RELATION_REMOVED: 'work_item.relation_removed',
    WORK_ITEM_MOVED: 'work_item.moved',
    WORK_ITEM_DELETED: 'work_item.deleted',
    WORK_ITEM_RESTORED: 'work_item.restored',
    COMMENT_ADDED: 'comment.added',
    REVIEW_ROUND_SENT: 'review_round.sent',
    REVIEW_ROUND_COMPLETED: 'review_round.completed',
    REVIEW_ROUND_RETURNED: 'review_round.returned',
    CYCLE_COMPLETED: 'cycle.completed',
    INTAKE_REQUEST_RECEIVED: 'intake_request.received',
    INTAKE_REQUEST_DECIDED: 'intake_request.decided',
    CHECKLIST_RECORD_STARTED: 'checklist_record.started',
    CHECK_RESULT_RECORDED: 'check_result.recorded',
    CHECKLIST_SECTION_SIGNED: 'checklist_section.signed_off',
    CHECKLIST_RECORD_MOVED: 'checklist_record.moved',
    CHECKLIST_RECORD_COMPLETED: 'checklist_record.completed',
    CHECKLIST_RECORD_CANCELLED: 'checklist_record.cancelled',
    PAGE_CREATED: 'page.created',
    PAGE_RENAMED: 'page.renamed',
    PAGE_MOVED: 'page.moved',
    PAGE_DELETED: 'page.deleted',
    PAGE_RESTORED: 'page.restored',
    PAGE_EDITED: 'page.edited',
    PAGE_COMMENT_ADDED: 'page_comment.added',
    // 5.1d: heard only through a rule's "Call webhook" (decision 659).
    WORK_ITEM_DUE: 'work_item.due',
    CYCLE_STARTED: 'cycle.started',
    MILESTONE_DUE: 'milestone.due',
    RULE_SCHEDULE_FIRED: 'automation_rule.schedule_fired',
};

/** "Send test"'s event: a delivery with no item, logged and never counted toward a hold. */
export const WEBHOOK_TEST_EVENT = 'webhook.test' as const;
/** Its catalogue-side name, as a delivery row stores it. */
export const WEBHOOK_TEST_EVENT_NAME = 'WEBHOOK_TEST' as const;

/** The events a webhook may choose, in the catalogue's order. */
export const WEBHOOK_EVENT_NAMES: readonly WebhookEventName[] = AUTOMATION_EVENT_NAMES.filter(
    (n): n is WebhookEventName => !isRuleScopedAutomationEvent(n),
);

function isNamedEvent(name: string): name is AutomationEventName {
    return Object.prototype.hasOwnProperty.call(WEBHOOK_PUBLIC_EVENT_NAMES, name);
}

/** Is `name` a catalogue event a webhook may listen to? */
export function isWebhookEvent(name: string): name is WebhookEventName {
    return isNamedEvent(name) && !isRuleScopedAutomationEvent(name);
}

/** A stored event name's public name; the test event's own, and the name itself for one the catalogue no longer has. */
export function publicEventName(name: string): string {
    if (name === WEBHOOK_TEST_EVENT_NAME) return WEBHOOK_TEST_EVENT;
    return isNamedEvent(name) ? WEBHOOK_PUBLIC_EVENT_NAMES[name] : name.toLowerCase();
}

/** The entity group a public name belongs to (its part before the dot), for the form's grouping. */
export function eventGroupOf(name: AutomationEventName): string {
    return WEBHOOK_PUBLIC_EVENT_NAMES[name].split('.', 1)[0]!;
}
