'use client';

/**
 * The Analytics tab (sub-phase 5.1b; the map's "The UI"): executions per
 * day by status on `@inflect/ui`'s charts with the same figures as a table,
 * the rates over finished executions, the busiest and slowest rules and the
 * commonest refusal codes, over 7, 30 or 90 days.
 *
 * Adapted from inflect-compliance's `src/app/t/[tenantSlug]/(app)/processes/AnalyticsTab.tsx`
 * (BUSL-1.1, PROVENANCE.md): its figures and layout, on Islestone's
 * `ChartSection` and execution statuses (no SLA figures, rule 9 of the map).
 */
import { useTranslations } from 'next-intl';
import { useMemo, useState } from 'react';

import { Bars, TimeSeriesChart, XAxis, YAxis, type TimeSeriesDatum } from '@inflect/ui/components/ui/charts';
import { ChartSection, FiguresTable } from '@/components/analytics/charts/ChartSection';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { AUTOMATION_ANALYTICS_WINDOWS, type AutomationAnalyticsData } from '@/lib/automation/types';

import { AutomationsTabs } from './AutomationsPage';
import { useAutomationAnalytics } from './data/use-automations';

type Values = { succeeded: number; failed: number; skipped: number; other: number };
type Datum = TimeSeriesDatum<Values>;
const SERIES = [
    { id: 'succeeded', className: 'text-content-success' },
    { id: 'failed', className: 'text-content-error' },
    { id: 'skipped', className: 'text-content-muted' },
    { id: 'other', className: 'text-content-info' },
] as const;

function percent(v: number | null): string {
    return v === null ? '—' : `${v}%`;
}

export function AutomationAnalyticsView() {
    const t = useTranslations('automations.analytics');
    const [days, setDays] = useState<number>(30);
    const read = useAutomationAnalytics(days);
    const data = read.data;
    return (
        <DashboardLayout header={{ title: t('title'), description: t('description') }} data-testid="automation-analytics">
            <AutomationsTabs />
            <div className="flex flex-wrap items-center gap-default">
                <ToggleGroup
                    ariaLabel={t('window')}
                    options={AUTOMATION_ANALYTICS_WINDOWS.map((d) => ({ value: String(d), label: t('days', { days: d }) }))}
                    selected={String(days)}
                    selectAction={(v: string) => setDays(Number(v))}
                />
                {data?.truncated && <p className="text-sm text-content-warning">{t('truncated')}</p>}
            </div>
            {read.error && (
                <p role="alert" className="text-sm text-content-error">
                    {t('loadFailed')}
                </p>
            )}
            {data && <Figures data={data} />}
            <ExecutionsChart data={data} loading={read.isLoading && !data} failed={!!read.error} />
            {data && <RuleTables data={data} />}
        </DashboardLayout>
    );
}

function Figures({ data }: { data: AutomationAnalyticsData }) {
    const tFig = useTranslations('automations.analytics.figures');
    const figures = [
        { key: 'rules', value: String(data.totalRules) },
        { key: 'on', value: String(data.enabledRules) },
        { key: 'held', value: String(data.heldRules) },
        { key: 'executions', value: String(data.totalExecutions) },
        { key: 'successRate', value: percent(data.successRate) },
        { key: 'failureRate', value: percent(data.failureRate) },
    ] as const;
    return (
        <section aria-labelledby="automation-figures" className="space-y-default">
            <h2 id="automation-figures" className="text-base font-semibold text-content-emphasis">
                {tFig('heading')}
            </h2>
            <dl className="grid grid-cols-2 gap-default sm:grid-cols-3 lg:grid-cols-6" data-testid="automation-figures">
                {figures.map((f) => (
                    <div key={f.key} className="rounded-md border border-border-subtle p-3">
                        <dt className="text-xs text-content-muted">{tFig(f.key)}</dt>
                        <dd className="text-lg font-semibold text-content-emphasis">{f.value}</dd>
                    </div>
                ))}
            </dl>
            <p className="text-xs text-content-muted">{tFig('ratesHint', { finished: data.finishedExecutions })}</p>
        </section>
    );
}

function ExecutionsChart({ data, loading, failed }: { data: AutomationAnalyticsData | undefined; loading: boolean; failed: boolean }) {
    const tChart = useTranslations('automations.analytics.chart');
    const tStatus = useTranslations('automations.analytics.series');
    const points = useMemo<Datum[]>(
        () => (data?.executions ?? []).map((d) => ({ date: new Date(`${d.date}T00:00:00.000Z`), values: { succeeded: d.succeeded, failed: d.failed, skipped: d.skipped, other: d.other } })),
        [data],
    );
    const series = useMemo(
        () => SERIES.map((s) => ({ id: s.id, isActive: true, valueAccessor: (d: Datum) => d.values[s.id], colorClassName: s.className })),
        [],
    );
    return (
        <ChartSection
            title={tChart('title')}
            testId="automation-executions-chart"
            legend={SERIES.map((s) => ({ label: tStatus(s.id), className: s.className }))}
            summary={data ? tChart('summary', { total: data.totalExecutions, days: data.windowDays }) : undefined}
            loading={loading}
            failed={failed}
            tooLarge={null}
            empty={!!data && data.executions.length === 0}
            chart={() => (
                <div className="h-full w-full" role="img" aria-label={tChart('aria', { total: data?.totalExecutions ?? 0, days: data?.windowDays ?? 0 })}>
                    <TimeSeriesChart
                        data={points}
                        series={series}
                        type="bar"
                        tooltipContent={(d) => tChart('tooltip', { succeeded: d.values.succeeded, failed: d.values.failed, skipped: d.values.skipped, other: d.values.other })}
                    >
                        <YAxis showGridLines />
                        <XAxis />
                        <Bars seriesStyles={SERIES.map((s) => ({ id: s.id, barClassName: s.className }))} />
                    </TimeSeriesChart>
                </div>
            )}
            table={() => (
                <FiguresTable
                    caption={tChart('caption')}
                    columns={[tChart('day'), tStatus('succeeded'), tStatus('failed'), tStatus('skipped'), tStatus('other')]}
                    rows={(data?.executions ?? []).map((d) => [d.date, d.succeeded, d.failed, d.skipped, d.other] as const)}
                />
            )}
        />
    );
}

function RuleTables({ data }: { data: AutomationAnalyticsData }) {
    const tTables = useTranslations('automations.analytics.tables');
    const unnamed = tTables('archivedRule');
    return (
        <div className="grid gap-section lg:grid-cols-3">
            <section aria-labelledby="automation-top-rules" className="space-y-default">
                <h2 id="automation-top-rules" className="text-base font-semibold text-content-emphasis">
                    {tTables('top')}
                </h2>
                {data.topRules.length === 0 ? (
                    <p className="text-sm text-content-muted">{tTables('none')}</p>
                ) : (
                    <FiguresTable
                        caption={tTables('top')}
                        columns={[tTables('rule'), tTables('executions'), tTables('failed'), tTables('successRate')]}
                        rows={data.topRules.map((r) => [r.name ?? unnamed, r.count, r.failed, percent(r.successRate)] as const)}
                    />
                )}
            </section>
            <section aria-labelledby="automation-slow-rules" className="space-y-default">
                <h2 id="automation-slow-rules" className="text-base font-semibold text-content-emphasis">
                    {tTables('slowest')}
                </h2>
                {data.slowestRules.length === 0 ? (
                    <p className="text-sm text-content-muted">{tTables('none')}</p>
                ) : (
                    <FiguresTable
                        caption={tTables('slowest')}
                        columns={[tTables('rule'), tTables('average'), tTables('finished')]}
                        rows={data.slowestRules.map((r) => [r.name ?? unnamed, tTables('seconds', { seconds: Math.round(r.averageMs / 100) / 10 }), r.finished] as const)}
                    />
                )}
            </section>
            <section aria-labelledby="automation-reasons" className="space-y-default">
                <h2 id="automation-reasons" className="text-base font-semibold text-content-emphasis">
                    {tTables('reasons')}
                </h2>
                {data.reasons.length === 0 ? (
                    <p className="text-sm text-content-muted">{tTables('none')}</p>
                ) : (
                    <FiguresTable caption={tTables('reasons')} columns={[tTables('code'), tTables('count')]} rows={data.reasons.map((r) => [r.code, r.count] as const)} />
                )}
            </section>
        </div>
    );
}
