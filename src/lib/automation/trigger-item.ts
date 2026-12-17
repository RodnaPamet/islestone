/**
 * Whether a trigger names a work item (sub-phase 5.1b), in a module of its own
 * so the rule's sheet, on the Automations pages' first load, does not carry the
 * builder's draft and the schedule's schema (`rule-draft.ts`, which re-exports
 * these; owner decision 753). Pure and client-safe.
 *
 * Written fresh for Islestone.
 */
import { AUTOMATION_EVENTS, type AutomationEventName } from '@/app-layer/automation/events';

/** Does the trigger name a work item, so item conditions and item actions apply? */
export function triggerHasItem(event: string): boolean {
    return event in AUTOMATION_EVENTS && AUTOMATION_EVENTS[event as AutomationEventName].item !== 'none';
}

/** Can the rule run on a work item a person names ("Run now")? Only when its trigger is about the item itself. */
export function triggerRunsOnItem(event: string): boolean {
    return event in AUTOMATION_EVENTS && AUTOMATION_EVENTS[event as AutomationEventName].item === 'entity';
}
