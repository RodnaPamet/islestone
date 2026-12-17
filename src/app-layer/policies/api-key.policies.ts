/**
 * Gates for API keys (sub-phase 5.2a; owner decisions 645 to 647 and 651;
 * ADR 0020). `api_keys.create` makes, replaces and revokes one's own keys
 * (Owners, Admins, Members); `api_keys.manage` sees and revokes every key of
 * the workspace (Owners, Admins). A Viewer and a Guest hold neither
 * (decision 204). Making or replacing a key is a person's act: an API key
 * never makes another key (`actsAsPerson`).
 *
 * The form offers only the scopes the person holds every permission key of
 * (decision 647), and the usecase refuses one they lack, naming it.
 *
 * Pages read `apiKeyAffordances` on the server; a component never restates
 * the rule. Written fresh for Islestone.
 */
import type { RequestContext } from '../types';
import { actsAsPerson } from './person-only.policies';
import type { ApiKeyAffordances } from '@/lib/api-keys/types';
import { API_KEY_SCOPES, SCOPE_PERMISSIONS, type ApiKeyScope } from '@/lib/api-keys/scopes';
import { hasPermission } from '@/lib/security/permission-key';

type Viewer = Pick<RequestContext, 'appPermissions' | 'apiKeyId' | 'actorType' | 'automation'> & { userId?: string };

export function mayCreateApiKeys(ctx: Viewer): boolean {
    return ctx.appPermissions.api_keys.create === true && actsAsPerson(ctx);
}

export function mayManageApiKeys(ctx: Viewer): boolean {
    return ctx.appPermissions.api_keys.manage === true && actsAsPerson(ctx);
}

/** The scopes whose every permission key the person holds now. */
export function scopesHeldBy(ctx: Pick<RequestContext, 'appPermissions'>): ApiKeyScope[] {
    return API_KEY_SCOPES.filter((scope) => SCOPE_PERMISSIONS[scope].every((key) => hasPermission(ctx.appPermissions, key)));
}

export function apiKeyAffordances(ctx: Viewer): ApiKeyAffordances {
    const create = mayCreateApiKeys(ctx);
    return { create, manageAll: mayManageApiKeys(ctx), scopes: create ? scopesHeldBy(ctx) : [] };
}
