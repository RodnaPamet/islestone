import { notFound } from 'next/navigation';

import { ImportView } from '@/components/settings/import/ImportView';
import { settingsPageAccess } from '@/lib/server/settings-pages.server';

/**
 * One import (sub-phase 5.5a; docs/imports.md): its file, mapping, people,
 * dry run, progress and outcome. The gate is the Settings page's own and the
 * switch's; what the page offers is the import's `viewer`, asked by its
 * route on the server.
 */
export default async function ImportPage({ params }: { params: Promise<{ tenantSlug: string; importId: string }> }) {
    const { tenantSlug, importId } = await params;
    const { imports } = await settingsPageAccess(tenantSlug);
    if (!imports.open) notFound();
    return <ImportView importId={importId} />;
}
