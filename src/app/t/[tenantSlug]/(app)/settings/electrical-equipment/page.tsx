import { getTranslations } from 'next-intl/server';

import { ElectricalEquipmentSettings } from '@/components/settings/ElectricalEquipmentSettings';
import { settingsPageAccess } from '@/lib/server/settings-pages.server';

/**
 * Settings → Equipment library (sub-phase 4.6b; owner decision 413): the
 * workspace's equipment datasheet values, copied onto a symbol when a person
 * picks an entry in an electrical design canvas's inspector. The gate is the
 * Settings page's own; the writes it offers are `equipmentLibraryAffordances`,
 * asked on the server.
 */
export default async function ElectricalEquipmentSettingsPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const { electricalEquipment } = await settingsPageAccess(tenantSlug);
    const t = await getTranslations('settings.electricalEquipment');
    return <ElectricalEquipmentSettings title={t('title')} manage={electricalEquipment.manage} />;
}
