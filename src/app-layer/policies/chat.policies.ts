/**
 * Who does what with Slack (sub-phase 5.4a; owner decisions 703 to 705;
 * ADR 0022; the map's "Authority (ADR 0003)").
 *
 *   - Settings → Chat, connecting and disconnecting a Slack workspace and
 *     removing another member's link: `integrations.manage` (Owners and
 *     Admins) and a signed-in person (`actsAsPerson`): never an API key, an
 *     automation, an agent or a job (rule 2).
 *   - Linking or unlinking one's own Slack account: `work_items.view` and a
 *     signed-in person, past the workspace's MFA gate (the page is under
 *     `(app)`). A Guest links nothing until 8.4 (decision 204; rule 29): it
 *     holds no key.
 *
 * Pages read `chatAffordances` on the server; a component never restates
 * the rule. Written fresh for Islestone.
 */
import type { ChatAffordances } from '@/lib/chat/types';
import { forbidden } from '@/lib/errors/types';
import { hasPermission } from '@/lib/security/permission-key';

import type { RequestContext } from '../types';
import { actsAsPerson, NOT_A_PERSON } from './person-only.policies';

type Viewer = Pick<RequestContext, 'appPermissions' | 'apiKeyId' | 'actorType' | 'automation'> & { userId?: string };

export function mayReadChatSettings(ctx: Pick<RequestContext, 'appPermissions'>): boolean {
    return hasPermission(ctx.appPermissions, 'integrations.manage');
}

export function mayManageChat(ctx: Viewer): boolean {
    return mayReadChatSettings(ctx) && actsAsPerson(ctx);
}

/** A member linking their own account: a person who reads work items. */
export function mayLinkChatAccount(ctx: Viewer): boolean {
    return hasPermission(ctx.appPermissions, 'work_items.view') && actsAsPerson(ctx);
}

export function assertMayReadChatSettings(ctx: RequestContext): void {
    if (!mayReadChatSettings(ctx)) throw forbidden('Chat needs the permission to manage integrations.');
}

export function assertMayManageChat(ctx: RequestContext): void {
    assertMayReadChatSettings(ctx);
    if (!actsAsPerson(ctx)) {
        throw forbidden('Chat is connected by the signed-in person, not by an API key, an agent or an automation.', { reason: NOT_A_PERSON });
    }
}

export function assertMayLinkChatAccount(ctx: RequestContext): void {
    if (!hasPermission(ctx.appPermissions, 'work_items.view')) throw forbidden('Linking a chat account needs the permission to view work items.');
    if (!actsAsPerson(ctx)) {
        throw forbidden('A chat account is linked by the signed-in person, not by an API key, an agent or an automation.', { reason: NOT_A_PERSON });
    }
}

export function chatAffordances(ctx: Viewer): ChatAffordances {
    return { read: mayReadChatSettings(ctx), manage: mayManageChat(ctx) };
}
