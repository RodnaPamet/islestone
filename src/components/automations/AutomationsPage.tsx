'use client';

/**
 * The Automations page (sub-phase 5.1b; the map's "The UI"): three tabs,
 * Rules, Execution log and Analytics, each its own address. The server
 * passes what the viewer may do (`automationPageAffordances`) and the view
 * configuration the builder's pickers read; nothing here asks a role or a
 * key.
 *
 * Written fresh for Islestone.
 */
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { WorkConfigProvider } from '@/components/work-items/data/use-work-config';
import type { AutomationPageAffordances } from '@/lib/automation/types';
import { AUTOMATION_PAGES } from '@/lib/automation/types';
import { useTenantHref } from '@/lib/tenant-context-provider';
import type { WorkItemViewConfig } from '@/lib/work-items/types';

import { AutomationAnalyticsView } from './AutomationAnalyticsView';
import { ExecutionLogView } from './ExecutionLogView';
import { RulesView } from './RulesView';

export type AutomationsTab = 'rules' | 'executions' | 'analytics';

/** The three tabs as links, the current one marked. */
export function AutomationsTabs() {
    const tTabs = useTranslations('automations.tabs');
    const tenantHref = useTenantHref();
    const pathname = usePathname();
    const tabs = [
        { key: 'rules', href: tenantHref(AUTOMATION_PAGES.rules) },
        { key: 'executions', href: tenantHref(AUTOMATION_PAGES.executions) },
        { key: 'analytics', href: tenantHref(AUTOMATION_PAGES.analytics) },
    ] as const;
    return (
        <nav aria-label={tTabs('label')} className="flex gap-tight border-b border-border-subtle" data-testid="automations-tabs">
            {tabs.map((tab) => {
                const current = pathname === tab.href;
                return (
                    <Link
                        key={tab.key}
                        href={tab.href}
                        aria-current={current ? 'page' : undefined}
                        className={
                            current
                                ? 'border-b-2 border-[var(--brand-default)] px-3 py-2 text-sm font-medium text-content-emphasis'
                                : 'border-b-2 border-transparent px-3 py-2 text-sm text-content-muted hover:text-content-emphasis'
                        }
                    >
                        {tTabs(tab.key)}
                    </Link>
                );
            })}
        </nav>
    );
}

export interface AutomationsPageProps {
    tab: AutomationsTab;
    affordances: AutomationPageAffordances;
    config: WorkItemViewConfig | null;
}

export function AutomationsPage({ tab, affordances, config }: AutomationsPageProps) {
    const view =
        tab === 'rules' ? (
            <RulesView affordances={affordances} configured={config !== null} />
        ) : tab === 'executions' ? (
            <ExecutionLogView affordances={affordances} />
        ) : (
            <AutomationAnalyticsView />
        );
    return config ? <WorkConfigProvider config={config}>{view}</WorkConfigProvider> : view;
}
