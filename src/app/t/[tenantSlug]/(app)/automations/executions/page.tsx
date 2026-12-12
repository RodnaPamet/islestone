import { AutomationsPage } from '@/components/automations/AutomationsPage';
import { automationsPageContext } from '@/lib/server/automation-pages.server';

/**
 * The Automations page's Execution log tab (sub-phase 5.1b): every
 * execution, newest first; `?execution=<id>` opens one with its cascade.
 */
export default async function AutomationsExecutionsPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const page = await automationsPageContext(tenantSlug);
    return <AutomationsPage tab="executions" affordances={page.affordances} config={page.config} />;
}
