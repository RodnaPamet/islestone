'use client';

/**
 * A webhook's delivery log (sub-phase 5.2c; docs/webhooks.md): its
 * deliveries of the last 30 days, newest first, filtered by status, read a
 * page at a time and again on an interval while shown. Each row: when, the
 * event, the status, the attempts and the answer (an HTTP status or why there
 * was none, never a response body); a row opens the delivery's sheet
 * (`?delivery=<id>`) with its attempts and the payload it carries. "Send
 * again" on an ended delivery and "Send again every failed delivery" over a
 * window are offered as the server says (`sendAgain`, `affordances.manage`).
 *
 * Written fresh for Islestone, on the shape of the automations' execution
 * log (`src/components/automations/ExecutionLogView.tsx`).
 */
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useCallback, useMemo, useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { CircleDotted } from '@inflect/ui/components/ui/icons/nucleo';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { EntityListPage } from '@/components/layout/EntityListPage';
import { SettingsFormModal } from '@/components/settings/SettingsFormModal';
import { FilterProvider, createFilterDefs, useFilters } from '@/components/ui/filter';
import { useToast } from '@/components/ui/hooks';
import { Sheet } from '@/components/ui/sheet';
import { StatusBadge } from '@/components/ui/status-badge';
import { createColumns } from '@/components/ui/table';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { useUrlFilterContext } from '@/lib/filters/use-url-filter-context';
import { publicEventName } from '@/lib/webhooks/events';
import { WEBHOOK_LIMITS, type WebhookAffordances, type WebhookDeliveryData, type WebhookDeliveryFailureValue, type WebhookDeliveryStatusValue } from '@/lib/webhooks/types';

import { WebhookStatus } from './WebhooksSettings';
import { useDelivery, useDeliveryLog, useWebhook, useWebhookWrites } from './data/use-webhooks';

export const DELIVERY_STATUSES: readonly WebhookDeliveryStatusValue[] = ['PENDING', 'SENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED'];

const DELIVERY_VARIANT: Record<WebhookDeliveryStatusValue, 'neutral' | 'info' | 'success' | 'error'> = {
    PENDING: 'neutral',
    SENDING: 'info',
    SUCCEEDED: 'success',
    FAILED: 'error',
    CANCELLED: 'neutral',
};

export function DeliveryStatusBadge({ status }: { status: WebhookDeliveryStatusValue }) {
    const tBadge = useTranslations('settings.webhooks.deliveryStatus');
    return (
        <StatusBadge variant={DELIVERY_VARIANT[status]} icon={null}>
            {tBadge(status)}
        </StatusBadge>
    );
}

/** What answered, or why nothing did, by a literal key per failure. */
function useAnswerText() {
    const tAnswer = useTranslations('settings.webhooks.failure');
    return (d: { httpStatus: number | null; failureCode: WebhookDeliveryFailureValue | null }): string => {
        if (d.httpStatus !== null) return tAnswer('HTTP_STATUS', { status: d.httpStatus });
        switch (d.failureCode) {
            case 'URL_REFUSED':
                return tAnswer('URL_REFUSED');
            case 'REDIRECT_REFUSED':
                return tAnswer('REDIRECT_REFUSED');
            case 'TIMED_OUT':
                return tAnswer('TIMED_OUT');
            case 'CONNECTION_FAILED':
                return tAnswer('CONNECTION_FAILED');
            case 'ATTEMPTS_EXHAUSTED':
                return tAnswer('ATTEMPTS_EXHAUSTED');
            case 'WEBHOOK_OFF':
                return tAnswer('WEBHOOK_OFF');
            case 'WEBHOOK_HELD':
                return tAnswer('WEBHOOK_HELD');
            case 'WEBHOOK_DELETED':
                return tAnswer('WEBHOOK_DELETED');
            default:
                return '—';
        }
    };
}

function useDeliveryFilterDefs() {
    const tDefs = useTranslations('settings.webhooks');
    return useMemo(
        () =>
            createFilterDefs({
                status: { label: tDefs('log.status'), icon: CircleDotted, options: DELIVERY_STATUSES.map((s) => ({ value: s, label: tDefs(`deliveryStatus.${s}`) })) },
            }),
        [tDefs],
    );
}

export function WebhookDeliveryLog({ webhookId, affordances }: { webhookId: string; affordances: WebhookAffordances }) {
    const defs = useDeliveryFilterDefs();
    const filterCtx = useUrlFilterContext(defs.filters, defs.filterKeys);
    return (
        <FilterProvider value={filterCtx}>
            <DeliveryLog webhookId={webhookId} affordances={affordances} filterDefs={defs.filters} />
        </FilterProvider>
    );
}

const WINDOW_HOURS = { day: 24, week: 24 * 7, month: 24 * 30 } as const;
type WindowKey = keyof typeof WINDOW_HOURS;

function DeliveryLog({ webhookId, affordances, filterDefs }: { webhookId: string; affordances: WebhookAffordances; filterDefs: ReturnType<typeof createFilterDefs>['filters'] }) {
    const t = useTranslations('settings.webhooks');
    const router = useRouter();
    const pathname = usePathname();
    const searchParams = useSearchParams();
    const toast = useToast();
    const { state } = useFilters();
    const status = state.status?.[0] as WebhookDeliveryStatusValue | undefined;
    const { data: webhook, error: webhookError } = useWebhook(webhookId);
    const log = useDeliveryLog(webhookId, status);
    const writes = useWebhookWrites();
    const answerText = useAnswerText();
    const [busy, setBusy] = useState<string | null>(null);
    const [batchOpen, setBatchOpen] = useState(false);
    const [windowKey, setWindowKey] = useState<WindowKey>('day');

    const openId = searchParams?.get('delivery') ?? null;
    const setOpen = useCallback(
        (id: string | null) => {
            const params = new URLSearchParams(searchParams?.toString() ?? '');
            if (id) params.set('delivery', id);
            else params.delete('delivery');
            const qs = params.toString();
            router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
        },
        [pathname, router, searchParams],
    );

    const sendAgain = useCallback(
        async (d: WebhookDeliveryData) => {
            setBusy(d.id);
            const refusal = await writes.sendAgain(webhookId, d.id);
            setBusy(null);
            if (refusal) toast.error(refusal);
            else {
                toast.success(t('log.sentAgain'));
                log.revalidate();
            }
        },
        [writes, webhookId, toast, t, log],
    );

    const columns = useMemo(
        () =>
            createColumns<WebhookDeliveryData>([
                {
                    id: 'when',
                    header: t('log.when'),
                    cell: ({ row }) => (
                        <button type="button" className="text-left text-content-emphasis hover:underline" onClick={() => setOpen(row.original.id)}>
                            {formatDateTime(row.original.createdAt)}
                        </button>
                    ),
                },
                { id: 'event', header: t('log.event'), cell: ({ row }) => <code className="text-xs">{row.original.type}</code> },
                { id: 'status', header: t('log.status'), cell: ({ row }) => <DeliveryStatusBadge status={row.original.status} /> },
                { id: 'attempts', header: t('log.attempts'), cell: ({ row }) => row.original.attemptCount },
                { id: 'answer', header: t('log.answer'), cell: ({ row }) => answerText(row.original) },
                {
                    id: 'actions',
                    header: t('log.actions'),
                    cell: ({ row }) =>
                        row.original.sendAgain ? (
                            <Button
                                variant="secondary"
                                size="sm"
                                loading={busy === row.original.id}
                                text={t('log.sendAgain')}
                                aria-label={t('log.sendAgainNamed', { when: formatDateTime(row.original.createdAt) })}
                                onClick={() => void sendAgain(row.original)}
                            />
                        ) : null,
                },
            ]),
        [t, setOpen, answerText, busy, sendAgain],
    );

    const submitBatch = async (): Promise<string | null> => {
        const now = Date.now();
        const result = await writes.sendFailedAgain(webhookId, { from: new Date(now - WINDOW_HOURS[windowKey] * 3_600_000).toISOString(), to: new Date(now + 60_000).toISOString() });
        if ('refusal' in result) return result.refusal;
        toast.success(t('log.batchQueued', { count: result.queued }));
        log.revalidate();
        return null;
    };

    return (
        <>
            <EntityListPage<WebhookDeliveryData>
                header={{
                    title: webhook ? t('log.title', { name: webhook.name }) : t('log.titleLoading'),
                    description: webhook ? (
                        <span className="flex flex-wrap items-center gap-tight">
                            <WebhookStatus webhook={webhook} />
                            <span className="font-mono">{webhook.urlMasked}</span>
                            <span>{t('log.kept', { days: WEBHOOK_LIMITS.logDays })}</span>
                        </span>
                    ) : undefined,
                    back: { smart: true },
                    actions: affordances.manage ? <Button variant="secondary" text={t('log.batch')} onClick={() => setBatchOpen(true)} /> : undefined,
                }}
                filters={{ defs: filterDefs, searchId: 'webhook-deliveries-search' }}
                table={{
                    data: log.items,
                    columns,
                    loading: log.isLoading,
                    error: log.error || webhookError ? t('loadFailed') : undefined,
                    getRowId: (r) => r.id,
                    selectionEnabled: false,
                    emptyState: t('log.empty'),
                    resourceName: (plural: boolean) => (plural ? t('log.resourcePlural') : t('log.resource')),
                    'data-testid': 'webhook-deliveries-table',
                }}
                tableFooter={log.hasMore ? <Button variant="secondary" text={t('log.loadMore')} onClick={log.loadMore} /> : undefined}
            />
            <DeliverySheet deliveryId={openId} onClose={() => setOpen(null)} onSendAgain={sendAgain} busy={busy} />
            <SettingsFormModal open={batchOpen} onOpenChange={(v) => !v && setBatchOpen(false)} title={t('log.batchTitle')} description={t('log.batchHint', { max: WEBHOOK_LIMITS.sendAgainMax })} submitLabel={t('log.batchSubmit')} onSubmit={submitBatch}>
                <ToggleGroup
                    ariaLabel={t('log.batchWindow')}
                    options={[
                        { value: 'day', label: t('log.lastDay'), id: 'webhook-batch-day' },
                        { value: 'week', label: t('log.lastWeek'), id: 'webhook-batch-week' },
                        { value: 'month', label: t('log.lastMonth'), id: 'webhook-batch-month' },
                    ]}
                    selected={windowKey}
                    selectAction={(v) => setWindowKey(v as WindowKey)}
                />
            </SettingsFormModal>
        </>
    );
}

function DeliverySheet({ deliveryId, onClose, onSendAgain, busy }: { deliveryId: string | null; onClose: () => void; onSendAgain: (d: WebhookDeliveryData) => Promise<void>; busy: string | null }) {
    const tSheet = useTranslations('settings.webhooks');
    const { data: delivery, error } = useDelivery(deliveryId);
    const answerText = useAnswerText();
    const title = tSheet('delivery.title');
    return (
        <Sheet open={deliveryId !== null} onOpenChange={(open: boolean) => !open && onClose()} title={title} size="lg">
            <Sheet.Header title={title} />
            <Sheet.Body>
                <div className="space-y-section" data-testid="webhook-delivery-sheet">
                    {error && !delivery && (
                        <p role="alert" className="text-sm text-content-error">
                            {tSheet('delivery.notFound')}
                        </p>
                    )}
                    {!delivery && !error && <p className="text-sm text-content-muted">{tSheet('loading')}</p>}
                    {delivery && (
                        <>
                            <section aria-labelledby="webhook-delivery-summary" className="space-y-default">
                                <h2 id="webhook-delivery-summary" className="sr-only">
                                    {tSheet('delivery.summary')}
                                </h2>
                                <div className="flex flex-wrap items-center gap-tight">
                                    <DeliveryStatusBadge status={delivery.status} />
                                    <span className="text-sm text-content-muted">{answerText(delivery)}</span>
                                </div>
                                <dl className="grid grid-cols-[max-content_1fr] gap-x-default gap-y-tight text-sm">
                                    <dt className="text-content-muted">{tSheet('delivery.id')}</dt>
                                    <dd className="font-mono text-xs break-all">{delivery.deliveryKey}</dd>
                                    <dt className="text-content-muted">{tSheet('log.event')}</dt>
                                    <dd className="font-mono text-xs">{publicEventName(delivery.eventName)}</dd>
                                    <dt className="text-content-muted">{tSheet('delivery.cause')}</dt>
                                    <dd>{tSheet(`cause.${delivery.cause}`)}</dd>
                                    <dt className="text-content-muted">{tSheet('delivery.occurred')}</dt>
                                    <dd>{formatDateTime(delivery.occurredAt)}</dd>
                                    {delivery.nextAttemptAt && (
                                        <>
                                            <dt className="text-content-muted">{tSheet('delivery.next')}</dt>
                                            <dd>{formatDateTime(delivery.nextAttemptAt)}</dd>
                                        </>
                                    )}
                                </dl>
                                {delivery.sendAgain && <Button variant="secondary" loading={busy === delivery.id} text={tSheet('log.sendAgain')} onClick={() => void onSendAgain(delivery)} />}
                            </section>
                            <section aria-labelledby="webhook-delivery-attempts" className="space-y-default">
                                <h2 id="webhook-delivery-attempts" className="text-base font-semibold text-content-emphasis">
                                    {tSheet('delivery.attempts')}
                                </h2>
                                {delivery.attempts.length === 0 ? (
                                    <p className="text-sm text-content-muted">{tSheet('delivery.noAttempts')}</p>
                                ) : (
                                    <ol className="divide-y divide-border-subtle text-sm" data-testid="webhook-delivery-attempts">
                                        {delivery.attempts.map((a) => (
                                            <li key={a.attemptNumber} className="flex flex-wrap items-center justify-between gap-tight py-2">
                                                <span>{tSheet('delivery.attempt', { n: a.attemptNumber, when: formatDateTime(a.startedAt) })}</span>
                                                <span className="text-content-muted">
                                                    {answerText(a)}
                                                    {a.elapsedMs !== null && ` · ${tSheet('delivery.elapsed', { ms: a.elapsedMs })}`}
                                                </span>
                                            </li>
                                        ))}
                                    </ol>
                                )}
                            </section>
                            <section aria-labelledby="webhook-delivery-payload" className="space-y-default">
                                <h2 id="webhook-delivery-payload" className="text-base font-semibold text-content-emphasis">
                                    {tSheet('delivery.payload')}
                                </h2>
                                <pre className="max-h-96 overflow-auto rounded-md border border-border-subtle bg-bg-subtle p-tight font-mono text-xs" data-testid="webhook-delivery-payload">
                                    {JSON.stringify(delivery.payload, null, 2)}
                                </pre>
                            </section>
                        </>
                    )}
                </div>
            </Sheet.Body>
        </Sheet>
    );
}
