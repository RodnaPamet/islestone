import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { ImportSettings } from '@/components/settings/import/ImportSettings';
import { settingsPageAccess } from '@/lib/server/settings-pages.server';

/**
 * Settings → Import (sub-phase 5.5a; docs/imports.md): the workspace's
 * imports and "CSV import", and since 5.5b the connected Jira sites while
 * Jira's own switch (`IMPORT_JIRA`) is open. The gate is the Settings page's
 * own; while the operator's switch (`IMPORTS`) is closed the page is a 404,
 * as its routes are. Whether the caller may run an import is `mayImport`,
 * asked on the server.
 */
export default async function ImportSettingsPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const { imports } = await settingsPageAccess(tenantSlug);
    if (!imports.open) notFound();
    const t = await getTranslations('settings.import');
    return <ImportSettings title={t('title')} mayStart={imports.start} jira={imports.jira} />;
}
