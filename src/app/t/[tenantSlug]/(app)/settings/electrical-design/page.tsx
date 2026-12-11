import { getTranslations } from 'next-intl/server';

import { ElectricalDesignSettings } from '@/components/settings/ElectricalDesignSettings';
import { settingsPageAccess } from '@/lib/server/settings-pages.server';

/**
 * Settings → Electrical design (sub-phase 4.6a; owner decision 411): the
 * workspace's switch for the electrical design canvas kind, its starter and
 * its tools. The gate is the Settings page's own; the write it offers is
 * `electricalDesignSettingsAffordances`, asked on the server.
 */
export default async function ElectricalDesignSettingsPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const { electricalDesign } = await settingsPageAccess(tenantSlug);
    const t = await getTranslations('settings.electricalDesign');
    return <ElectricalDesignSettings title={t('title')} manage={electricalDesign.manage} />;
}
