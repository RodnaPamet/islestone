/**
 * Whom an automation execution acts as (sub-phase 5.1a; docs/porting/maps/5.1.md,
 * "Who an automation acts as"; owner decision 617; the map's rule 2).
 *
 * Every execution acts as the workspace's system user (`sys_<tenantId>`,
 * `buildTenantSystemJobContext`), never as a person: nothing in an execution
 * depends on who made the rule. The context says so and holds only its
 * action's keys:
 *
 *   - `actorType: 'AUTOMATION'` and `automation: { ruleId, executionId,
 *     rootExecutionId, depth }`, which carries the cascade to every event the
 *     execution's writes cause (decision 621);
 *   - `appPermissions` cut to the action's keys (`AUTOMATION_ACTION_KEYS`) and
 *     the two read keys every action needs to find the item
 *     (`AUTOMATION_READ_KEYS`); never `buildSystemContext`'s whole ADMIN set;
 *   - the role MEMBER, whose visibility is every live project as an admin's
 *     is, without an admin's standing (a comment's moderation, an admin
 *     key): the rule's scope is what narrows the projects it touches;
 *   - the coarse flags: read, write only when the action writes, never admin
 *     or export.
 *
 * The same keys are asked of the PERSON who saves the rule
 * (`automation-rules.ts`), so a rule never lends its maker's keys to someone
 * who lacks them.
 *
 * Written fresh for Islestone, replacing inflect-compliance's
 * `resolveActorCtx` (`action-executor.ts` L36–L119 at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e), which acted as the rule's author.
 */
import { getPermissionsForRole, type PermissionSet } from '@/lib/permissions';
import type { PermissionKey } from '@/lib/security/permission-key';

import { buildTenantSystemJobContext } from '../context-system';
import type { AutomationActionConfig, AutomationActionTypeName } from '../schemas/automation.schemas';
import type { AutomationContextMark, RequestContext } from '../types';

/** Each action's own keys (decision 617): asked of the saver, and the only keys its execution holds. */
export const AUTOMATION_ACTION_KEYS: Readonly<Record<AutomationActionTypeName, readonly PermissionKey[]>> = {
    NOTIFY: [],
    SET_FIELD: ['work_items.edit'],
    ASSIGN: ['work_items.assign'],
    ADD_COMMENT: ['work_items.comment'],
    CREATE_WORK_ITEM: ['work_items.create', 'projects.view'],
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

/** A permission set holding exactly `keys` (every other key false). */
export function permissionsHolding(keys: readonly PermissionKey[]): PermissionSet {
    const set = getPermissionsForRole('GUEST');
    const out = JSON.parse(JSON.stringify(set)) as Record<string, Record<string, boolean>>;
    for (const key of keys) {
        const [domain, action] = key.split('.') as [string, string];
        const bag = out[domain];
        if (bag && action in bag) bag[action] = true;
    }
    return out as unknown as PermissionSet;
}

/** The context one execution's action runs under. */
export async function automationContext(input: {
    tenantId: string;
    tenantSlug?: string;
    action: AutomationActionConfig;
    mark: AutomationContextMark;
}): Promise<RequestContext> {
    const base = await buildTenantSystemJobContext({
        tenantId: input.tenantId,
        tenantSlug: input.tenantSlug,
        job: 'automation',
        requestId: `automation-${input.mark.executionId}`,
    });
    const keys = [...AUTOMATION_READ_KEYS, ...actionKeysFor(input.action)];
    const writes = AUTOMATION_ACTION_KEYS[input.action.actionType].length > 0;
    return {
        ...base,
        role: 'MEMBER',
        actorType: 'AUTOMATION',
        automation: input.mark,
        permissions: { canRead: true, canWrite: writes, canAdmin: false, canExport: false },
        appPermissions: permissionsHolding(keys),
    };
}

/** The context the engine itself reads and records under: the system user, reading only. */
export async function automationEngineContext(tenantId: string, tenantSlug?: string): Promise<RequestContext> {
    const base = await buildTenantSystemJobContext({ tenantId, tenantSlug, job: 'automation-engine' });
    return {
        ...base,
        role: 'MEMBER',
        permissions: { canRead: true, canWrite: false, canAdmin: false, canExport: false },
        appPermissions: permissionsHolding(AUTOMATION_READ_KEYS),
    };
}
