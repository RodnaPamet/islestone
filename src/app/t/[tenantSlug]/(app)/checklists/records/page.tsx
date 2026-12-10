import { getTranslations } from 'next-intl/server';

import { ChecklistRecordsList } from '@/components/checklists/record/ChecklistRecordsList';
import { recordsPageContext } from '@/lib/server/checklist-pages.server';

/**
 * The Checklists page's Records tab (sub-phase 4.5b; decision 479):
 * every visible project's records, newest first, each opening its page.
 * Read under `checklists.view`, asked on the server (a 404 otherwise);
 * "Checklist record" starts one only for a viewer who holds `checklists.record`.
 */
export default async function ChecklistRecordsPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const { projects, canStart } = await recordsPageContext(tenantSlug);
    const t = await getTranslations('checklists.records');
    return <ChecklistRecordsList title={t('title')} description={t('description')} tabsBase="/checklists" projects={projects} canStart={canStart} />;
}
