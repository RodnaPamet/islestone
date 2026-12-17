'use client';

/**
 * The Rules tab (sub-phase 5.1b; the map's "The UI"): every live rule with
 * its trigger, action, scope, who made it, its status and its last
 * execution, filtered by status, trigger, action and project. A name opens
 * the rule's sheet (`?rule=<id>`, where the rule bells link); "Rule" opens
 * the builder and "Templates" the template library, both only for a viewer
 * the server says may build rules. "List / Flow" (5.1c, kept in the address
 * as `?view=flow`) shows the same filtered rules as cards and arrows
 * (`RuleFlowView`, loaded on demand).
 *
 * Adapted from inflect-compliance's `src/app/t/[tenantSlug]/(app)/processes/RulesTab.tsx`
 * (BUSL-1.1, PROVENANCE.md): its columns and filter set, on Islestone's
 * `EntityListPage` and rule shape.
 */
import dynamic from 'next/dynamic';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useCallback, useMemo, useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Bolt, CircleDotted, Folder, Plus, Workflow } from '@inflect/ui/components/ui/icons/nucleo';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { EntityListPage } from '@/components/layout/EntityListPage';
import { ListPageShell } from '@/components/layout/ListPageShell';
import { PageHeader } from '@/components/layout/PageHeader';
import { FilterToolbar } from '@/components/filters/FilterToolbar';
import { FilterProvider, createFilterDefs, useFilters } from '@/components/ui/filter';
import { StatusBadge } from '@/components/ui/status-badge';
import { createColumns } from '@/components/ui/table';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { useWorkConfig } from '@/components/work-items/data/use-work-config';
import { AUTOMATION_EVENT_NAMES } from '@/app-layer/automation/events';
import { AUTOMATION_ACTION_TYPES } from '@/lib/automation/action-config';
import type { AutomationPageAffordances, AutomationRuleData } from '@/lib/automation/types';
import type { RuleDraft } from '@/lib/automation/rule-draft';
import { useUrlFilterContext } from '@/lib/filters/use-url-filter-context';

import { AutomationsTabs } from './AutomationsPage';
import { useAutomationRules } from './data/use-automations';
import { RuleFlowView } from './RuleFlowView';
import { RuleSheet } from './RuleSheet';
import { actionWords, statusKey, triggerWords } from './rule-words';
import { useRuleNames } from './use-rule-names';

/** The builder and the template library, loaded when first opened (decision 481's pattern). */
const RuleBuilderModal = dynamic(() => import('./builder/RuleBuilderModal').then((m) => m.RuleBuilderModal), { ssr: false });
const TemplateLibrary = dynamic(() => import('./TemplateLibrary').then((m) => m.TemplateLibrary), { ssr: false });

export const STATUS_VARIANT = { held: 'warning', DRAFT: 'neutral', ENABLED: 'success', DISABLED: 'neutral', ARCHIVED: 'neutral' } as const;

const STATUS_FILTER = ['ENABLED', 'held', 'DISABLED', 'DRAFT'] as const;

function useRuleFilterDefs() {
    const tFilters = useTranslations('automations');
    const config = useWorkConfig();
    return useMemo(
        () =>
            createFilterDefs({
                status: { label: tFilters('filters.status'), icon: CircleDotted, options: STATUS_FILTER.map((s) => ({ value: s, label: tFilters(`status.${s}`) })) },
                trigger: { label: tFilters('filters.trigger'), icon: Bolt, options: AUTOMATION_EVENT_NAMES.map((e) => ({ value: e, label: tFilters(`events.${e}`) })) },
                action: { label: tFilters('filters.action'), icon: Workflow, options: AUTOMATION_ACTION_TYPES.map((a) => ({ value: a, label: tFilters(`actions.${a}`) })) },
                project: {
                    label: tFilters('filters.project'),
                    icon: Folder,
                    options: [{ value: 'workspace', label: tFilters('scopeWorkspace') }, ...config.projects.filter((p) => !p.archived).map((p) => ({ value: p.id, label: p.name }))],
                },
            }),
        [tFilters, config.projects],
    );
}

export interface RulesViewProps {
    affordances: AutomationPageAffordances;
    /** Whether the page holds the view configuration (the builder's pickers). */
    configured: boolean;
}

export function RulesView(props: RulesViewProps) {
    const defs = useRuleFilterDefs();
    const filterCtx = useUrlFilterContext(defs.filters, defs.filterKeys);
    return (
        <FilterProvider value={filterCtx}>
            <RulesList {...props} filterDefs={defs.filters} />
        </FilterProvider>
    );
}

/** How the Rules tab shows its rules (5.1c): the list, or the flow view. Anything else in the address is the list. */
export type RulesViewMode = 'list' | 'flow';
export const rulesViewOf = (value: string | null | undefined): RulesViewMode => (value === 'flow' ? 'flow' : 'list');

/** What the builder opens on: a rule to change, a template's draft, or nothing (a new rule). */
export type BuilderTarget = { mode: 'create'; draft?: RuleDraft } | { mode: 'edit'; rule: AutomationRuleData };

function RulesList({ affordances, configured, filterDefs }: RulesViewProps & { filterDefs: ReturnType<typeof createFilterDefs>['filters'] }) {
    const t = useTranslations('automations');
    const router = useRouter();
    const pathname = usePathname();
    const searchParams = useSearchParams();
    const { state, search } = useFilters();
    const { data, error, isLoading } = useAutomationRules();
    const rules = useMemo(() => data?.items ?? [], [data]);
    const names = useRuleNames(rules, { webhooks: affordances.heldKeys.includes('integrations.manage') });
    const [builder, setBuilder] = useState<BuilderTarget | null>(null);
    const [library, setLibrary] = useState(false);

    const openRuleId = searchParams?.get('rule') ?? null;
    const view = rulesViewOf(searchParams?.get('view'));
    const setParam = useCallback(
        (key: 'rule' | 'view', value: string | null) => {
            const params = new URLSearchParams(searchParams?.toString() ?? '');
            if (value) params.set(key, value);
            else params.delete(key);
            const qs = params.toString();
            router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
        },
        [pathname, router, searchParams],
    );
    const setOpenRule = useCallback((id: string | null) => setParam('rule', id), [setParam]);
    const setView = useCallback((mode: RulesViewMode) => setParam('view', mode === 'flow' ? 'flow' : null), [setParam]);

    const shown = useMemo(() => {
        const q = search.trim().toLowerCase();
        return rules.filter((r) => {
            if (q && !r.name.toLowerCase().includes(q)) return false;
            if (state.status?.length && !state.status.includes(statusKey(r))) return false;
            if (state.trigger?.length && !state.trigger.includes(r.triggerEvent)) return false;
            if (state.action?.length && !state.action.includes(r.actionType)) return false;
            if (state.project?.length && !state.project.includes(r.projectId ?? 'workspace')) return false;
            return true;
        });
    }, [rules, search, state]);

    const tWords = useCallback((key: string, values?: Record<string, string | number>) => t(key, values), [t]);

    const columns = useMemo(
        () =>
            createColumns<AutomationRuleData>([
                {
                    id: 'name',
                    header: t('col.name'),
                    cell: ({ row }) => (
                        <button type="button" className="text-left text-content-emphasis hover:underline" onClick={() => setOpenRule(row.original.id)}>
                            {row.original.name}
                        </button>
                    ),
                },
                { id: 'trigger', header: t('col.trigger'), cell: ({ row }) => triggerWords(tWords, row.original.triggerEvent) },
                { id: 'action', header: t('col.action'), cell: ({ row }) => actionWords(tWords, row.original, names) },
                { id: 'scope', header: t('col.scope'), cell: ({ row }) => (row.original.projectId ? (names.project(row.original.projectId) ?? t('words.unknown')) : t('scopeWorkspace')) },
                { id: 'createdBy', header: t('col.createdBy'), cell: ({ row }) => names.person(row.original.createdByUserId) ?? t('formerMember') },
                {
                    id: 'status',
                    header: t('col.status'),
                    cell: ({ row }) => {
                        const s = statusKey(row.original);
                        return (
                            <StatusBadge variant={STATUS_VARIANT[s]} icon={null}>
                                {t(`status.${s}`)}
                            </StatusBadge>
                        );
                    },
                },
                { id: 'lastExecuted', header: t('col.lastExecuted'), cell: ({ row }) => formatDateTime(row.original.lastExecutedAt, t('never')) },
            ]),
        [t, tWords, names, setOpenRule],
    );

    const openRule = rules.find((r) => r.id === openRuleId) ?? null;

    const actions = (
        <div className="flex flex-wrap items-center gap-tight">
            <ToggleGroup
                ariaLabel={t('view.label')}
                options={[
                    { value: 'list', label: t('view.list') },
                    { value: 'flow', label: t('view.flow') },
                ]}
                selected={view}
                selectAction={(v) => setView(rulesViewOf(v))}
            />
            {affordances.manage && configured && (
                <>
                    <Button variant="secondary" text={t('templatesButton')} onClick={() => setLibrary(true)} />
                    <Button variant="primary" icon={<Plus />} text={t('newRule')} onClick={() => setBuilder({ mode: 'create' })} />
                </>
            )}
        </div>
    );

    const overlays = (
        <>
            <RuleSheet
                ruleId={openRuleId}
                fallback={openRule}
                rules={rules}
                affordances={affordances}
                onClose={() => setOpenRule(null)}
                onOpenRule={setOpenRule}
                onEdit={(rule) => setBuilder({ mode: 'edit', rule })}
            />
            {builder && (
                <RuleBuilderModal
                    target={builder}
                    rules={rules}
                    heldKeys={affordances.heldKeys}
                    onClose={() => setBuilder(null)}
                    onSaved={(rule) => {
                        setBuilder(null);
                        setOpenRule(rule.id);
                    }}
                />
            )}
            {library && (
                <TemplateLibrary
                    onClose={() => setLibrary(false)}
                    onChoose={(draft) => {
                        setLibrary(false);
                        setBuilder({ mode: 'create', draft });
                    }}
                />
            )}
        </>
    );

    if (view === 'flow') {
        return (
            <ListPageShell>
                <ListPageShell.Header>
                    <PageHeader title={t('title')} description={t('description')} actions={actions} />
                </ListPageShell.Header>
                <ListPageShell.Filters className="space-y-section">
                    <FilterToolbar filters={filterDefs} searchId="automation-rules-search" searchPlaceholder={t('searchPlaceholder')} />
                    <AutomationsTabs />
                </ListPageShell.Filters>
                <ListPageShell.Body>
                    {error ? (
                        <p role="alert" className="p-4 text-sm text-content-error">
                            {t('loadFailed')}
                        </p>
                    ) : isLoading ? (
                        <p className="p-4 text-sm text-content-muted">{t('loading')}</p>
                    ) : (
                        <RuleFlowView
                            shown={shown}
                            rules={rules}
                            manage={affordances.manage}
                            heldKeys={affordances.heldKeys}
                            names={names}
                            onOpenRule={setOpenRule}
                            onShowList={() => setView('list')}
                        />
                    )}
                </ListPageShell.Body>
                {overlays}
            </ListPageShell>
        );
    }

    return (
        <>
            <EntityListPage<AutomationRuleData>
                header={{
                    title: t('title'),
                    description: t('description'),
                    actions,
                }}
                banner={<AutomationsTabs />}
                filters={{ defs: filterDefs, searchId: 'automation-rules-search', searchPlaceholder: t('searchPlaceholder') }}
                table={{
                    data: shown,
                    columns,
                    loading: isLoading,
                    error: error ? t('loadFailed') : undefined,
                    getRowId: (r) => r.id,
                    selectionEnabled: false,
                    emptyState: affordances.manage ? t('emptyManage') : t('empty'),
                    resourceName: (plural: boolean) => (plural ? t('resourcePlural') : t('resource')),
                    'data-testid': 'automation-rules-table',
                }}
            />
            {overlays}
        </>
    );
}
