import { ChecklistEditor } from '@/components/checklists/ChecklistEditor';
import { newChecklistContext } from '@/lib/server/checklist-pages.server';

/**
 * A new checklist of one project (sub-phase 4.5a; decision 467): a 404 for a
 * viewer who may not create one there, or an archived project.
 */
export default async function NewProjectChecklistPage({ params }: { params: Promise<{ tenantSlug: string; projectKey: string }> }) {
    const { tenantSlug, projectKey } = await params;
    const ctx = await newChecklistContext(tenantSlug, decodeURIComponent(projectKey).toUpperCase());
    return <ChecklistEditor initial={null} project={ctx.project} canManage={ctx.canManage} types={ctx.types} />;
}
