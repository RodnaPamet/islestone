/**
 * What the chat pages read on the server (sub-phase 5.4a; ADR 0022): whether
 * a member's own chat accounts page is offered (`work_items.view`, a person;
 * a guest is not, decision 204). Settings → Chat reads `settingsPageAccess`.
 * Never asked in a component.
 *
 * Written fresh for Islestone.
 */
import { getTenantCtx } from '@/app-layer/context';
import { mayLinkChatAccount } from '@/app-layer/policies/chat.policies';
import { isAppError } from '@/lib/errors/types';

export async function chatAccountsPageOffered(tenantSlug: string): Promise<boolean> {
    try {
        return mayLinkChatAccount(await getTenantCtx({ tenantSlug }));
    } catch (err) {
        if (isAppError(err)) return false;
        throw err;
    }
}
