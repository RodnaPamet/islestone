/**
 * What the Automations pages read on the server (sub-phase 5.1b; the map's
 * "The UI"): the request context, whether the viewer reads automations at
 * all (a 404 otherwise, as every refused page), what the page offers
 * (`automationPageAffordances`: building rules, and the keys an action may
 * need that the viewer holds), and the view configuration the builder's
 * pickers and the conditions' filter toolbar read. Nothing here is decided in
 * a component.
 *
 * Written fresh for Islestone.
 */
import { notFound } from 'next/navigation';

import { getTenantCtx } from '@/app-layer/context';
import { automationPageAffordances, mayReadAutomations } from '@/app-layer/policies/automation.policies';
import { getWorkItemViewConfig } from '@/app-layer/usecases/work-item-views';
import type { AutomationPageAffordances } from '@/lib/automation/types';
import { isAppError } from '@/lib/errors/types';
import type { WorkItemViewConfig } from '@/lib/work-items/types';

export interface AutomationsPageContext {
    affordances: AutomationPageAffordances;
    /** NULL for a viewer who may not read work items or their configuration: the builder names no project, state or label. */
    config: WorkItemViewConfig | null;
}

export async function automationsPageContext(tenantSlug: string): Promise<AutomationsPageContext> {
    const ctx = await getTenantCtx({ tenantSlug });
    if (!mayReadAutomations(ctx)) notFound();
    let config: WorkItemViewConfig | null = null;
    try {
        config = await getWorkItemViewConfig(ctx);
    } catch (err) {
        if (!(isAppError(err) && (err.status === 403 || err.status === 404))) throw err;
    }
    return { affordances: automationPageAffordances(ctx), config };
}
