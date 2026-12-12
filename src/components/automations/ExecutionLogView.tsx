'use client';

/**
 * The Execution log tab (sub-phase 5.1b; the map's "The UI"): every
 * execution, newest first, with its status, rule, item, depth and reason,
 * filtered by status and rule, read a page at a time and again on an
 * interval while shown. A row opens the execution's sheet
 * (`?execution=<id>`): its event, its outcome, the other executions of its
 * cascade, and Cancel or "Run again" where the server's routes allow them.
 *
 * Adapted from inflect-compliance's `MonitorTab`
 * (`src/app/t/[tenantSlug]/(app)/processes/MonitorTab.tsx`) and
 * `ExecutionsPanel` (`src/components/processes/ExecutionsPanel.tsx`; BUSL-1.1,
 * PROVENANCE.md): the
 * newest-first log and its detail, on Islestone's execution rows and routes.
 */
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useCallback, useMemo, useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { CircleDotted, Workflow } from '@inflect/ui/components/ui/icons/nucleo';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { EntityListPage } from '@/components/layout/EntityListPage';
import { FilterProvider, createFilterDefs, useFilters } from '@/components/ui/filter';
import { useToast } from '@/components/ui/hooks';
import { Sheet } from '@/components/ui/sheet';
import { StatusBadge } from '@/components/ui/status-badge';
import { createColumns } from '@/components/ui/table';
import { useWorkItemRefs } from '@/components/work-items/data/use-work-item-refs';
import { useUrlFilterContext } from '@/lib/filters/use-url-filter-context';
import { useTenantHref } from '@/lib/tenant-context-provider';
import type { AutomationExecutionData, AutomationExecutionStatusName, AutomationPageAffordances } from '@/lib/automation/types';

import { AutomationsTabs } from './AutomationsPage';
import { automationRefusal, useAutomationRules, useAutomationWrites, useExecution, useExecutionLog, useExecutionsOfRoot } from './data/use-automations';

export const EXECUTION_STATUSES: readonly AutomationExecutionStatusName[] = ['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED', 'TIMED_OUT'];

const EXECUTION_VARIANT: Record<AutomationExecutionStatusName, 'neutral' | 'info' | 'success' | 'error' | 'warning'> = {
    PENDING: 'neutral',
    RUNNING: 'info',
    SUCCEEDED: 'success',
    FAILED: 'error',
    SKIPPED: 'neutral',
    CANCELLED: 'neutral',
    TIMED_OUT: 'warning',
};

export function ExecutionStatusBadge({ status }: { status: AutomationExecutionStatusName }) {
    const tBadge = useTranslations('automations.executionStatus');
    return (
        <StatusBadge variant={EXECUTION_VARIANT[status]} icon={null}>
            {tBadge(status)}
        </StatusBadge>
    );
}

/** The item an execution is about, when its event names one: the entity or `data.workItemId`. */
export function executionItemId(e: Pick<AutomationExecutionData, 'entityType' | 'entityId' | 'payload'>): string | null {
    if (e.entityType === 'WorkItem') return e.entityId;
    const data = e.payload && typeof e.payload === 'object' ? (e.payload as { data?: Record<string, unknown> }).data : undefined;
    const w = data?.workItemId;
    return typeof w === 'string' ? w : null;
}

function useExecutionFilterDefs() {
    const tDefs = useTranslations('automations');
    const { data } = useAutomationRules();
    return useMemo(
        () =>
            createFilterDefs({
                status: { label: tDefs('filters.status'), icon: CircleDotted, options: EXECUTION_STATUSES.map((s) => ({ value: s, label: tDefs(`executionStatus.${s}`) })) },
                rule: { label: tDefs('filters.rule'), icon: Workflow, options: (data?.items ?? []).map((r) => ({ value: r.id, label: r.name })) },
            }),
        [tDefs, data],
    );
}

export function ExecutionLogView({ affordances }: { affordances: AutomationPageAffordances }) {
    const defs = useExecutionFilterDefs();
    const filterCtx = useUrlFilterContext(defs.filters, defs.filterKeys);
    return (
        <FilterProvider value={filterCtx}>
            <ExecutionLog affordances={affordances} filterDefs={defs.filters} />
        </FilterProvider>
    );
}

function ExecutionLog({ affordances, filterDefs }: { affordances: AutomationPageAffordances; filterDefs: ReturnType<typeof createFilterDefs>['filters'] }) {
    const t = useTranslations('automations');
    const router = useRouter();
    const pathname = usePathname();
    const searchParams = useSearchParams();
    const { state } = useFilters();
    const filters = useMemo(
        () => ({ status: state.status?.[0] as AutomationExecutionStatusName | undefined, ruleId: state.rule?.[0] }),
        [state.status, state.rule],
    );
    const log = useExecutionLog(filters);
    const { data: rulesData } = useAutomationRules();
    const ruleName = useMemo(() => new Map((rulesData?.items ?? []).map((r) => [r.id, r.name])), [rulesData]);

    const openId = searchParams?.get('execution') ?? null;
    const setOpen = useCallback(
        (id: string | null) => {
            const params = new URLSearchParams(searchParams?.toString() ?? '');
            if (id) params.set('execution', id);
            else params.delete('execution');
            const qs = params.toString();
            router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
        },
        [pathname, router, searchParams],
    );

    const columns = useMemo(
        () =>
            createColumns<AutomationExecutionData>([
                {
                    id: 'when',
                    header: t('col.when'),
                    cell: ({ row }) => (
                        <button type="button" className="text-left text-content-emphasis hover:underline" onClick={() => setOpen(row.original.id)}>
                            {formatDateTime(row.original.createdAt)}
                        </button>
                    ),
                },
                { id: 'rule', header: t('col.rule'), cell: ({ row }) => ruleName.get(row.original.ruleId) ?? t('archivedRule') },
                { id: 'trigger', header: t('col.trigger'), cell: ({ row }) => t(`events.${row.original.triggerEvent}`) },
                { id: 'status', header: t('col.status'), cell: ({ row }) => <ExecutionStatusBadge status={row.original.status} /> },
                { id: 'depth', header: t('col.depth'), cell: ({ row }) => row.original.depth },
                { id: 'reason', header: t('col.reason'), cell: ({ row }) => (row.original.failureReason ? <code className="text-xs">{row.original.failureReason}</code> : '—') },
            ]),
        [t, ruleName, setOpen],
    );

    return (
        <>
            <EntityListPage<AutomationExecutionData>
                header={{ title: t('log.title'), description: t('log.description') }}
                banner={<AutomationsTabs />}
                filters={{ defs: filterDefs, searchId: 'automation-executions-search' }}
                table={{
                    data: log.items,
                    columns,
                    loading: log.isLoading,
                    error: log.error ? t('loadFailed') : undefined,
                    getRowId: (r) => r.id,
                    selectionEnabled: false,
                    emptyState: t('log.empty'),
                    resourceName: (plural: boolean) => (plural ? t('log.resourcePlural') : t('log.resource')),
                    'data-testid': 'automation-executions-table',
                }}
                tableFooter={log.hasMore ? <Button variant="secondary" text={t('loadMore')} onClick={log.loadMore} /> : undefined}
            />
            <ExecutionSheet executionId={openId} ruleName={(id) => ruleName.get(id) ?? null} affordances={affordances} onClose={() => setOpen(null)} onOpen={setOpen} />
        </>
    );
}

export function ExecutionSheet({
    executionId,
    ruleName,
    affordances,
    onClose,
    onOpen,
}: {
    executionId: string | null;
    ruleName: (id: string) => string | null;
    affordances: AutomationPageAffordances;
    onClose: () => void;
    onOpen: (id: string) => void;
}) {
    const tExec = useTranslations('automations');
    const { data: execution, error } = useExecution(executionId);
    const title = tExec('execution.title');
    return (
        <Sheet open={executionId !== null} onOpenChange={(open: boolean) => !open && onClose()} title={title} size="lg">
            <Sheet.Header title={title} />
            <Sheet.Body>
                <div className="space-y-section" data-testid="automation-execution-sheet">
                    {error && !execution && (
                        <p role="alert" className="text-sm text-content-error">
                            {tExec('execution.notFound')}
                        </p>
                    )}
                    {!execution && !error && <p className="text-sm text-content-muted">{tExec('loading')}</p>}
                    {execution && <ExecutionDetails execution={execution} ruleName={ruleName} affordances={affordances} onOpen={onOpen} />}
                </div>
            </Sheet.Body>
        </Sheet>
    );
}

function ExecutionDetails({
    execution,
    ruleName,
    affordances,
    onOpen,
}: {
    execution: AutomationExecutionData;
    ruleName: (id: string) => string | null;
    affordances: AutomationPageAffordances;
    onOpen: (id: string) => void;
}) {
    const tDetails = useTranslations('automations');
    const toast = useToast();
    const writes = useAutomationWrites();
    const [busy, setBusy] = useState<'cancel' | 'again' | null>(null);
    const rootId = execution.rootExecutionId ?? execution.id;
    const { data: cascade } = useExecutionsOfRoot(rootId);
    const others = (cascade?.items ?? []).filter((e) => e.id !== execution.id);
    const finished = !['PENDING', 'RUNNING'].includes(execution.status);
    const itemId = executionItemId(execution);

    const act = async (kind: 'cancel' | 'again') => {
        setBusy(kind);
        try {
            if (kind === 'cancel') {
                await writes.cancel(execution.id);
                toast.success(tDetails('execution.cancelled'));
            } else {
                await writes.runAgain(execution.ruleId, execution.id);
                toast.success(tDetails('execution.queued'));
            }
        } catch (err) {
            toast.error(automationRefusal(err, tDetails('writes.failed')));
        } finally {
            setBusy(null);
        }
    };

    return (
        <>
            <section aria-labelledby="execution-summary" className="space-y-default">
                <h2 id="execution-summary" className="sr-only">
                    {tDetails('execution.summary')}
                </h2>
                <div className="flex flex-wrap items-center gap-tight">
                    <ExecutionStatusBadge status={execution.status} />
                    {execution.failureReason && <code className="text-xs text-content-muted">{execution.failureReason}</code>}
                </div>
                {execution.failureDetail && <p className="text-sm text-content-default">{execution.failureDetail}</p>}
                <dl className="grid grid-cols-[max-content_1fr] gap-x-default gap-y-tight text-sm">
                    <dt className="text-content-muted">{tDetails('col.rule')}</dt>
                    <dd>{ruleName(execution.ruleId) ?? tDetails('archivedRule')}</dd>
                    <dt className="text-content-muted">{tDetails('col.trigger')}</dt>
                    <dd>{tDetails(`events.${execution.triggerEvent}`)}</dd>
                    <dt className="text-content-muted">{tDetails('execution.cause')}</dt>
                    <dd>{tDetails(`cause.${execution.triggeredBy}`)}</dd>
                    {itemId && (
                        <>
                            <dt className="text-content-muted">{tDetails('execution.item')}</dt>
                            <dd>
                                <ItemLink itemId={itemId} />
                            </dd>
                        </>
                    )}
                    <dt className="text-content-muted">{tDetails('col.depth')}</dt>
                    <dd>{execution.depth}</dd>
                    <dt className="text-content-muted">{tDetails('execution.started')}</dt>
                    <dd>{formatDateTime(execution.startedAt)}</dd>
                    <dt className="text-content-muted">{tDetails('execution.finished')}</dt>
                    <dd>{formatDateTime(execution.finishedAt)}</dd>
                </dl>
                {affordances.manage && (
                    <div className="flex flex-wrap gap-tight">
                        {!finished && <Button variant="secondary" loading={busy === 'cancel'} text={tDetails('execution.cancel')} onClick={() => void act('cancel')} />}
                        {finished && <Button variant="secondary" loading={busy === 'again'} text={tDetails('execution.runAgain')} onClick={() => void act('again')} />}
                    </div>
                )}
            </section>
            <section aria-labelledby="execution-cascade" className="space-y-default">
                <h2 id="execution-cascade" className="text-base font-semibold text-content-emphasis">
                    {tDetails('execution.cascade')}
                </h2>
                {others.length === 0 ? (
                    <p className="text-sm text-content-muted">{tDetails('execution.alone')}</p>
                ) : (
                    <ul className="divide-y divide-border-subtle text-sm" data-testid="automation-execution-cascade">
                        {others.map((e) => (
                            <li key={e.id} className="flex flex-wrap items-center justify-between gap-tight py-2">
                                <button type="button" className="text-left hover:underline" onClick={() => onOpen(e.id)}>
                                    {tDetails('execution.cascadeRow', { rule: ruleName(e.ruleId) ?? tDetails('archivedRule'), depth: e.depth })}
                                </button>
                                <ExecutionStatusBadge status={e.status} />
                            </li>
                        ))}
                    </ul>
                )}
            </section>
        </>
    );
}

/** The execution's item by its key and title, read under the reader's visibility ("No access" alike for a gone item). */
function ItemLink({ itemId }: { itemId: string }) {
    const tItem = useTranslations('automations.execution');
    const tenantHref = useTenantHref();
    const ids = useMemo(() => [itemId], [itemId]);
    const ref = useWorkItemRefs(ids).get(itemId);
    if (!ref) return <span className="text-content-muted">{tItem('itemLoading')}</span>;
    if (ref.access !== 'read') return <span className="text-content-muted">{tItem('noAccess')}</span>;
    return (
        <a href={tenantHref(`/work-items/${encodeURIComponent(ref.key)}`)} className="hover:underline">
            {tItem('itemLabel', { key: ref.key, title: ref.title })}
        </a>
    );
}
