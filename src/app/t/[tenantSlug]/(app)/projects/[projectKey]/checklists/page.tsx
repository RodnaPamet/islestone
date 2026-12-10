import { getTranslations } from 'next-intl/server';

import { ChecklistsView } from '@/components/checklists/ChecklistsView';
import { newChecklistPage } from '@/lib/checklists/types';
import { projectChecklistsPageContext } from '@/lib/server/checklist-pages.server';

/**
 * A project's checklists (sub-phase 4.5a; decision 479), reached from the
 * project page. Created and changed under `checklists.manage` (decision 467),
 * asked on the server; an archived project's are read-only. An unknown or
 * invisible project is a 404. Its records are the second tab (4.5b).
 */
export default async function ProjectChecklistsPage({ params }: { params: Promise<{ tenantSlug: string; projectKey: string }> }) {
    const { tenantSlug, projectKey } = await params;
    const prefix = decodeURIComponent(projectKey).toUpperCase();
    const { project, canManage } = await projectChecklistsPageContext(tenantSlug, prefix);
    const t = await getTranslations('checklists');
    return (
        <ChecklistsView
            scope={{ kind: 'project', projectId: project.id }}
            tabsBase={`/projects/${project.keyPrefix}/checklists`}
            title={t('projectTitle', { project: project.name })}
            description={t('projectDescription')}
            newHref={canManage ? newChecklistPage(project.keyPrefix) : undefined}
            readOnlyNote={project.archived ? t('projectArchived') : undefined}
        />
    );
}
