/**
 * Settings → API keys' own server gate (sub-phase 5.2a; owner decision 651;
 * the 5.2 map's rule 28): `getTenantServerContext` (membership and the
 * workspace MFA gate), then `mayOpenApiKeySettings` (`api_keys.create` or
 * `api_keys.manage`) or a 404, then what the page offers,
 * `apiKeyAffordances`. It never calls `settingsPageAccess`: a Member reaches
 * this one Settings page and still gets a 404 on every other.
 *
 * Written fresh for Islestone.
 */
import { notFound } from 'next/navigation';

import { apiKeyAffordances } from '@/app-layer/policies/api-key.policies';
import { mayOpenApiKeySettings, mayOpenSettings } from '@/components/layout/nav-config';
import type { ApiKeyAffordances } from '@/lib/api-keys/types';
import { getSessionOrThrow } from '@/lib/auth/session';
import { isAppError } from '@/lib/errors/types';
import { getTenantServerContext } from '@/lib/server/tenant-context.server';

export async function apiKeySettingsPageAccess(tenantSlug: string): Promise<{
    affordances: ApiKeyAffordances;
    /** The rest of Settings is open to the viewer (the page's back link leads there only then). */
    settingsOpen: boolean;
}> {
    const session = await getSessionOrThrow();
    let ctx;
    try {
        ctx = await getTenantServerContext({
            tenantSlug,
            userId: session.userId,
            session: {
                membershipTenantIds: session.membershipTenantIds,
                mfaPendingTenantIds: session.mfaPendingTenantIds,
            },
        });
    } catch (err) {
        if (isAppError(err) && (err.status === 404 || err.status === 403)) notFound();
        throw err;
    }
    if (!mayOpenApiKeySettings(ctx.appPermissions)) notFound();
    return {
        // A signed-in person (a page has no API key): the person-only predicates hold.
        affordances: apiKeyAffordances({ appPermissions: ctx.appPermissions, userId: session.userId }),
        settingsOpen: mayOpenSettings(ctx.appPermissions, ctx.membershipRole),
    };
}
