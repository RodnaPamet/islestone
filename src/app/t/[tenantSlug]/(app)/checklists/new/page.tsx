import { ChecklistEditor } from '@/components/checklists/ChecklistEditor';
import { newChecklistContext } from '@/lib/server/checklist-pages.server';

/**
 * A new workspace checklist (sub-phase 4.5a; decision 467): a 404 for a
 * viewer who may not create one, asked on the server.
 */
export default async function NewChecklistPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const ctx = await newChecklistContext(tenantSlug, null);
    return <ChecklistEditor initial={null} project={null} canManage={ctx.canManage} types={ctx.types} />;
}
