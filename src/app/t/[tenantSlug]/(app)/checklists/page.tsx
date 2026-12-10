import { getTranslations } from 'next-intl/server';

import { ChecklistsView } from '@/components/checklists/ChecklistsView';
import { newChecklistPage } from '@/lib/checklists/types';
import { checklistsPageContext } from '@/lib/server/checklist-pages.server';

/**
 * The Checklists page (sub-phase 4.5a; decision 479): the workspace's
 * checklists and every visible project's, each opening its editor. Read under
 * `checklists.view`, asked on the server (a 404 otherwise); "Checklist"
 * creates a workspace checklist only for a viewer who may (decision 467).
 * Its second tab, Checklist records, is `/checklists/records` (4.5b).
 */
export default async function ChecklistsPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const { affordances, projects } = await checklistsPageContext(tenantSlug);
    const t = await getTranslations('checklists');
    return (
        <ChecklistsView
            scope={{ kind: 'all' }}
            tabsBase="/checklists"
            title={t('title')}
            description={t('description')}
            projects={projects}
            newHref={affordances.manageWorkspaceChecklists ? newChecklistPage(null) : undefined}
        />
    );
}
