/**
 * Who does what with webhooks (sub-phase 5.2c; owner decision 653; ADR 0020).
 * Webhooks are the workspace's: made, changed, read and their log read by a
 * holder of `integrations.manage` (Owners and Admins), and every change is a
 * signed-in person's act (`actsAsPerson`): an API key, an automation or an
 * agent never configures egress. A Guest holds the key nowhere until 8.4
 * (decision 204). Deliveries are built as the workspace's system user.
 *
 * Pages read `webhookAffordances` on the server; a component never restates
 * the rule. Written fresh for Islestone.
 */
import { forbidden } from '@/lib/errors/types';
import { hasPermission } from '@/lib/security/permission-key';
import type { WebhookAffordances } from '@/lib/webhooks/types';

import type { RequestContext } from '../types';
import { actsAsPerson, NOT_A_PERSON } from './person-only.policies';

type Viewer = Pick<RequestContext, 'appPermissions' | 'apiKeyId' | 'actorType' | 'automation'> & { userId?: string };

/** Reads webhooks and their delivery log (decision 653: `integrations.manage` reads too). */
export function mayReadWebhooks(ctx: Pick<RequestContext, 'appPermissions'>): boolean {
    return hasPermission(ctx.appPermissions, 'integrations.manage');
}

/** Makes, changes, tests, sends again and deletes webhooks: the key and a person. */
export function mayManageWebhooks(ctx: Viewer): boolean {
    return mayReadWebhooks(ctx) && actsAsPerson(ctx);
}

export function assertMayReadWebhooks(ctx: RequestContext): void {
    if (!mayReadWebhooks(ctx)) throw forbidden('Webhooks need the permission to manage integrations.');
}

export function assertMayManageWebhooks(ctx: RequestContext): void {
    assertMayReadWebhooks(ctx);
    if (!actsAsPerson(ctx)) {
        throw forbidden('Webhooks are changed by the signed-in person, not by an API key, an agent or an automation.', { reason: NOT_A_PERSON });
    }
}

export function webhookAffordances(ctx: Viewer): WebhookAffordances {
    return { read: mayReadWebhooks(ctx), manage: mayManageWebhooks(ctx) };
}
