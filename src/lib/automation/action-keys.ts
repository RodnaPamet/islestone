/**
 * The keys an automation rule's action acts with (sub-phase 5.1a, moved here
 * by 5.1b so the builder can name them; docs/porting/maps/5.1.md, "Who an
 * automation acts as"; owner decision 617). Asked of the person who saves the
 * rule, and the only keys its execution holds (`automation-context.ts`).
 *
 * Client-safe: type imports only. Written fresh for Islestone.
 */
import type { PermissionKey } from '@/lib/security/permission-key';
import type { AutomationActionConfig, AutomationActionTypeName } from '@/lib/automation/action-config';

/** Each action's own keys (decision 617): asked of the saver, and the only keys its execution holds. */
export const AUTOMATION_ACTION_KEYS: Readonly<Record<AutomationActionTypeName, readonly PermissionKey[]>> = {
    NOTIFY: [],
    SET_FIELD: ['work_items.edit'],
    ASSIGN: ['work_items.assign'],
    ADD_COMMENT: ['work_items.comment'],
    CREATE_WORK_ITEM: ['work_items.create', 'projects.view'],
    // 5.1d. A review step is an item's edit (decision 627); a webhook's
    // delivery is queued by the engine and needs no key to run (the saver's
    // `integrations.manage` below is asked at save only).
    ADD_REVIEW_STEP: ['work_items.edit'],
    WEBHOOK: [],
};

/**
 * Keys asked of the person SAVING a rule beyond those its execution holds:
 * "Call webhook" names a webhook only someone who manages webhooks may point
 * a rule at (the map's "Keys": `integrations.manage` for a webhook). The
 * execution never holds it: queuing a delivery is the engine's own act.
 */
const SAVE_ONLY_KEYS: Readonly<Record<AutomationActionTypeName, readonly PermissionKey[]>> = {
    NOTIFY: [],
    SET_FIELD: [],
    ASSIGN: [],
    ADD_COMMENT: [],
    CREATE_WORK_ITEM: [],
    ADD_REVIEW_STEP: [],
    WEBHOOK: ['integrations.manage'],
};

/** The reads every execution needs to find and test the item it acts on. */
export const AUTOMATION_READ_KEYS: readonly PermissionKey[] = ['work_items.view', 'projects.view'];

/**
 * The keys one rule's action needs: its type's, plus `goals.view` for a Set
 * field that names a goal (setting a goal asks it, decision 211).
 */
export function actionKeysFor(action: AutomationActionConfig): PermissionKey[] {
    const keys = [...AUTOMATION_ACTION_KEYS[action.actionType]];
    if (action.actionType === 'SET_FIELD' && action.config.field === 'goal' && action.config.goalId !== null) keys.push('goals.view');
    return keys;
}

/**
 * The keys the person saving a rule must hold (decision 617): the action's, a
 * webhook's `integrations.manage`, and (5.4b) the same key for a Notify that
 * posts to chat channels: a channel is added and removed under it (C14), so
 * only someone who manages chat points a rule at one. The execution never
 * holds it: queuing a post is the engine's own act.
 */
export function saveKeysFor(action: AutomationActionConfig): PermissionKey[] {
    const keys = [...actionKeysFor(action), ...SAVE_ONLY_KEYS[action.actionType]];
    if (action.actionType === 'NOTIFY' && action.config.chatChannelIds.length > 0) keys.push('integrations.manage');
    return keys;
}

/** Every key any action may need: the set the Automations page asks the server which of the viewer holds. */
export const AUTOMATION_SAVE_KEYS: readonly PermissionKey[] = ['work_items.edit', 'work_items.assign', 'work_items.comment', 'work_items.create', 'projects.view', 'goals.view', 'integrations.manage'];
