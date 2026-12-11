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
import { forbidden } from '@/lib/errors/types';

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
