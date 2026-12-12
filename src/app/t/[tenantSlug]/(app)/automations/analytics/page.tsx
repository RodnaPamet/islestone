import { AutomationsPage } from '@/components/automations/AutomationsPage';
import { automationsPageContext } from '@/lib/server/automation-pages.server';

/**
 * The Automations page's Analytics tab (sub-phase 5.1b): executions per day
 * by status, the rates, the busiest and slowest rules and the commonest
 * refusal codes.
 */
export default async function AutomationsAnalyticsPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const page = await automationsPageContext(tenantSlug);
    return <AutomationsPage tab="analytics" affordances={page.affordances} config={page.config} />;
}
