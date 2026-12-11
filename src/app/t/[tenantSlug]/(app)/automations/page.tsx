import { AutomationsPage } from '@/components/automations/AutomationsPage';
import { automationsPageContext } from '@/lib/server/automation-pages.server';

/**
 * The Automations page (sub-phase 5.1b; the map's "The UI"): the Rules tab.
 * Read under `automations.view`, asked on the server (a 404 otherwise); the
 * builder and every write are offered only as the server's affordances say.
 * `?rule=<id>` opens a rule's sheet (the rule bells link there, decision 639).
 */
export default async function AutomationsRulesPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const page = await automationsPageContext(tenantSlug);
    return <AutomationsPage tab="rules" affordances={page.affordances} config={page.config} />;
}
