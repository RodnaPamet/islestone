/**
 * Gates for automations (sub-phase 5.1a; docs/porting/maps/5.1.md, "Keys";
 * owner decision 616). `automations.view` reads rules and their execution
 * log (Owners, Admins, Members); `automations.manage` creates, changes, turns
 * on and off, archives, re-runs and cancels, and sets the workspace's
 * execution limits (Owners and Admins). A rule writes as the workspace's
 * system user with its action's keys alone (decision 617), so the saver must
 * also hold those keys: the usecase asks that, never this gate.
 *
 * An agent never writes a rule (the map's rule 10, ADR 0003): an API key or
 * an agent context is refused by `assertWritesRuleAsPerson`.
 *
 * Written fresh for Islestone, in the shape of `checklist.policies.ts`.
 */
import { AUTOMATION_SAVE_KEYS } from '@/lib/automation/action-keys';
import type { AutomationPageAffordances } from '@/lib/automation/types';
import { forbidden } from '@/lib/errors/types';
import { hasPermission } from '@/lib/security/permission-key';

import type { RequestContext } from '../types';
import { actsAsPerson } from './person-only.policies';

export type AutomationViewer = Pick<RequestContext, 'permissions' | 'appPermissions'>;

function granted(ctx: AutomationViewer, read: (p: NonNullable<RequestContext['appPermissions']>) => boolean | undefined): boolean {
    if (!ctx.appPermissions) return true;
    return read(ctx.appPermissions) === true;
}

export function mayReadAutomations(ctx: AutomationViewer): boolean {
    return ctx.permissions.canRead && granted(ctx, (p) => p.automations?.view);
}

export function mayManageAutomations(ctx: AutomationViewer): boolean {
    return ctx.permissions.canWrite && granted(ctx, (p) => p.automations?.manage);
}

export interface AutomationAffordances {
    view: boolean;
    manage: boolean;
}

export function automationAffordances(ctx: AutomationViewer & Pick<RequestContext, 'userId' | 'apiKeyId' | 'actorType' | 'automation'>): AutomationAffordances {
    return { view: mayReadAutomations(ctx), manage: mayManageAutomations(ctx) && actsAsPerson(ctx) };
}

/**
 * What the Automations page offers its viewer (sub-phase 5.1b), asked on the
 * server: reading, building, and which of the keys an action may need the
 * viewer holds, so the builder offers an action only to a saver the usecase
 * would let save it (decision 617). Never asked in a component.
 */
export function automationPageAffordances(ctx: AutomationViewer & Pick<RequestContext, 'userId' | 'apiKeyId' | 'actorType' | 'automation'>): AutomationPageAffordances {
    const base = automationAffordances(ctx);
    const perms = ctx.appPermissions;
    return {
        ...base,
        heldKeys: base.manage && perms ? AUTOMATION_SAVE_KEYS.filter((k) => hasPermission(perms, k)) : [],
    };
}

export function assertCanReadAutomations(ctx: RequestContext): void {
    if (!mayReadAutomations(ctx)) throw forbidden('You do not have permission to view automations.');
}

export function assertCanManageAutomations(ctx: RequestContext): void {
    if (!mayManageAutomations(ctx)) throw forbidden('You do not have permission to manage automations.');
}

/** A rule is a person's act: never an API key, an agent, a job or an automation (the map's rule 10). */
export function assertWritesRuleAsPerson(ctx: RequestContext): void {
    if (!actsAsPerson(ctx)) throw forbidden('Only a person can change an automation rule.', { reason: 'NOT_A_PERSON' });
}
