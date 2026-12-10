import { getTranslations } from 'next-intl/server';

import { ChecklistRecordsList } from '@/components/checklists/record/ChecklistRecordsList';
import { projectChecklistRecordsPageContext } from '@/lib/server/checklist-pages.server';

/**
 * A project's records (sub-phase 4.5b; decision 479), the second tab of
 * its Checklists page. Started under `checklists.record`, asked on the
 * server, and never in an archived project. An unknown or invisible project
 * is a 404.
 */
export default async function ProjectChecklistRecordsPage({ params }: { params: Promise<{ tenantSlug: string; projectKey: string }> }) {
    const { tenantSlug, projectKey } = await params;
    const prefix = decodeURIComponent(projectKey).toUpperCase();
    const { project, canStart } = await projectChecklistRecordsPageContext(tenantSlug, prefix);
    const t = await getTranslations('checklists.records');
    return (
        <ChecklistRecordsList
            title={t('projectTitle', { project: project.name })}
            description={t('projectDescription')}
            tabsBase={`/projects/${project.keyPrefix}/checklists`}
            projectId={project.id}
            projects={[project]}
            canStart={canStart}
        />
    );
}
