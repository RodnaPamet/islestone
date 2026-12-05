import { getTranslations } from 'next-intl/server';

import { FileSettings } from '@/components/settings/FileSettings';
import { settingsPageAccess } from '@/lib/server/settings-pages.server';

/**
 * Settings → Files (sub-phase 4.4a; docs/porting/maps/4.4.md, "UI rules" 13;
 * owner decision 453): storage used, the two File limits and the
 * workspace's switch. The gate is the Settings page's own; the write it
 * offers is `fileSettingsAffordances`, asked on the server.
 */
export default async function FileSettingsPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const { files } = await settingsPageAccess(tenantSlug);
    const t = await getTranslations('settings.files');
    return <FileSettings title={t('title')} manage={files.manage} />;
}
