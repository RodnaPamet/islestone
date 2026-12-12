import { ApiKeysSettings } from '@/components/settings/api-keys/ApiKeysSettings';
import { apiKeySettingsPageAccess } from '@/lib/server/api-key-pages.server';

/**
 * Settings → API keys (sub-phase 5.2a; owner decisions 645 to 651). Its own
 * gate, `apiKeySettingsPageAccess` (`api_keys.create` or `api_keys.manage`;
 * never `mayOpenSettings`, the map's rule 28), so a Member reaches this one
 * Settings page; what it offers is asked on the server.
 */
export default async function ApiKeysSettingsPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const { affordances, settingsOpen } = await apiKeySettingsPageAccess(tenantSlug);
    return <ApiKeysSettings affordances={affordances} settingsOpen={settingsOpen} />;
}
