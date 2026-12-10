import { ChecklistEditor } from '@/components/checklists/ChecklistEditor';
import { checklistEditorContext } from '@/lib/server/checklist-pages.server';

/**
 * One checklist's editor, either scope (sub-phase 4.5a; decisions 467 and
 * 468): read by everyone who reads checklists, changed by a viewer the server
 * says may change its scope. An unknown or invisible checklist is a 404.
 */
export default async function ChecklistPage({ params }: { params: Promise<{ tenantSlug: string; checklistId: string }> }) {
    const { tenantSlug, checklistId } = await params;
    const ctx = await checklistEditorContext(tenantSlug, checklistId);
    return <ChecklistEditor key={`${ctx.checklist?.id}-${ctx.checklist?.currentVersionNumber}`} initial={ctx.checklist} project={ctx.project} canManage={ctx.canManage} types={ctx.types} />;
}
