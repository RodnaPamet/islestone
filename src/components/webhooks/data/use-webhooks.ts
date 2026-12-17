'use client';

/**
 * Settings → Webhooks' reads and writes (sub-phase 5.2c; docs/webhooks.md).
 * Reads go through the tenant SWR cache at the routes' own paths; writes
 * through `apiSend`, a change on the webhook's version (`If-Match`). Deleting
 * goes through the undo toast (`tests/guards/undo-toast-coverage.test.ts`
 * lists this file): the row leaves the list at once and the DELETE is sent
 * when the window closes. A create or "Replace secret" answers the signing
 * secret, which the page shows once and keeps nowhere else.
 *
 * Nothing here decides who may write: the page receives the affordances,
 * asked on the server, and each delivery its `sendAgain`.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useMemo } from 'react';
import { useSWRConfig } from 'swr';
import useSWRInfinite from 'swr/infinite';

import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import { ApiClientError, apiGet, apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import type {
    WebhookData,
    WebhookDeliveryDetail,
    WebhookDeliveryPage,
    WebhookDeliveryStatusValue,
    WebhookListResponse,
    WebhookWithSecret,
} from '@/lib/webhooks/types';

export const WEBHOOK_PATHS = {
    list: '/webhooks',
    one: (id: string) => `/webhooks/${encodeURIComponent(id)}`,
    secret: (id: string) => `/webhooks/${encodeURIComponent(id)}/secret`,
    test: (id: string) => `/webhooks/${encodeURIComponent(id)}/test`,
    deliveries: (id: string) => `/webhooks/${encodeURIComponent(id)}/deliveries`,
    sendFailedAgain: (id: string) => `/webhooks/${encodeURIComponent(id)}/send-again`,
    delivery: (id: string) => `/webhook-deliveries/${encodeURIComponent(id)}`,
    sendAgain: (id: string) => `/webhook-deliveries/${encodeURIComponent(id)}/send-again`,
} as const;

export const DELIVERY_PAGE_SIZE = 50;
/** How often a shown delivery log is read again (no change notice carries a delivery). */
export const DELIVERY_LOG_REFRESH_MS = 15_000;

/** The refusal a person reads: the server's sentence, or `fallback`. */
export function webhookRefusal(err: unknown, fallback: string): string {
    return err instanceof ApiClientError && err.reason ? err.reason : fallback;
}

export function useWebhooks() {
    return useTenantSWR<WebhookListResponse>(WEBHOOK_PATHS.list);
}

/** One webhook with its whole URL (the edit form and the log's header). */
export function useWebhook(id: string | null) {
    return useTenantSWR<WebhookData>(id ? WEBHOOK_PATHS.one(id) : null);
}

/** The projects a webhook may be limited to: those the person sees. */
export function useWebhookProjects(enabled: boolean) {
    return useTenantSWR<Array<{ id: string; name: string; keyPrefix: string; archivedAt: string | null }>>(enabled ? '/projects' : null);
}

export interface WebhookBody {
    name: string;
    url: string;
    eventNames: string[];
    projectId: string | null;
}

function deliveryLogPath(webhookId: string, status: WebhookDeliveryStatusValue | undefined, cursor: string | null): string {
    const params = new URLSearchParams({ limit: String(DELIVERY_PAGE_SIZE) });
    if (status) params.set('status', status);
    if (cursor) params.set('cursor', cursor);
    return `${WEBHOOK_PATHS.deliveries(webhookId)}?${params.toString()}`;
}

/** A webhook's delivery log, newest first, a page at a time ("Load more"). */
export function useDeliveryLog(webhookId: string, status: WebhookDeliveryStatusValue | undefined) {
    const apiUrl = useTenantApiUrl();
    const getKey = useCallback(
        (index: number, previous: WebhookDeliveryPage | null) => {
            if (index > 0 && (!previous || !previous.pageInfo.nextCursor)) return null;
            return apiUrl(deliveryLogPath(webhookId, status, index === 0 ? null : previous!.pageInfo.nextCursor));
        },
        [apiUrl, webhookId, status],
    );
    const swr = useSWRInfinite<WebhookDeliveryPage, ApiClientError | Error>(getKey, (url: string) => apiGet<WebhookDeliveryPage>(url), {
        revalidateFirstPage: true,
        revalidateOnFocus: true,
        refreshInterval: DELIVERY_LOG_REFRESH_MS,
    });
    const items = useMemo(() => (swr.data ?? []).flatMap((p) => p.items), [swr.data]);
    const hasMore = swr.data?.[swr.data.length - 1]?.pageInfo.hasNextPage ?? false;
    return { items, hasMore, loadMore: () => void swr.setSize(swr.size + 1), isLoading: swr.isLoading, error: swr.error, revalidate: () => void swr.mutate() };
}

/** One delivery with its attempts and payload. */
export function useDelivery(id: string | null) {
    return useTenantSWR<WebhookDeliveryDetail>(id ? WEBHOOK_PATHS.delivery(id) : null);
}

export function useWebhookWrites() {
    const apiUrl = useTenantApiUrl();
    const { mutate } = useSWRConfig();
    const toast = useToast();
    const triggerUndo = useToastWithUndo();
    const t = useTranslations('settings.webhooks');

    const revalidate = useCallback(() => mutate(apiUrl(WEBHOOK_PATHS.list)), [mutate, apiUrl]);
    const revalidateOne = useCallback(
        (id: string) => Promise.all([revalidate(), mutate(apiUrl(WEBHOOK_PATHS.one(id))), mutate((key) => typeof key === 'string' && key.includes(WEBHOOK_PATHS.deliveries(id)))]),
        [mutate, apiUrl, revalidate],
    );
    const setList = useCallback(
        (update: (data: WebhookListResponse | undefined) => WebhookListResponse | undefined) =>
            mutate<WebhookListResponse>(apiUrl(WEBHOOK_PATHS.list), (current) => update(current), { revalidate: false }),
        [mutate, apiUrl],
    );

    const remove = useCallback(
        (webhook: WebhookData, onRemoved?: () => void) => {
            let before: WebhookListResponse | undefined;
            void setList((data) => {
                before = data;
                return data && { ...data, webhooks: data.webhooks.filter((w) => w.id !== webhook.id) };
            });
            triggerUndo({
                message: t('deleted', { name: webhook.name }),
                undoMessage: t('undo'),
                action: () => apiSend('DELETE', apiUrl(WEBHOOK_PATHS.one(webhook.id))),
                undoAction: () => {
                    void setList(() => before);
                },
                onCommit: () => {
                    void revalidate();
                    onRemoved?.();
                },
                onError: (err) => {
                    void setList(() => before).then(() => revalidate());
                    toast.error(webhookRefusal(err, t('failed')));
                },
            });
        },
        [setList, triggerUndo, t, apiUrl, revalidate, toast],
    );

    return useMemo(
        () => ({
            /** Add a webhook: its signing secret to show once, or the refusal. */
            async create(body: WebhookBody): Promise<{ created: WebhookWithSecret } | { refusal: string }> {
                try {
                    const created = await apiSend<WebhookWithSecret>('POST', apiUrl(WEBHOOK_PATHS.list), body);
                    await revalidate();
                    return { created };
                } catch (err) {
                    return { refusal: webhookRefusal(err, t('failed')) };
                }
            },
            /** Change a webhook on the version it was read at. */
            async update(webhook: WebhookData, body: Partial<WebhookBody> & { status?: 'ENABLED' | 'DISABLED' }): Promise<{ webhook: WebhookData } | { refusal: string }> {
                try {
                    const updated = await apiSend<WebhookData>('PATCH', apiUrl(WEBHOOK_PATHS.one(webhook.id)), body, { ifMatch: webhook.version });
                    await revalidateOne(webhook.id);
                    return { webhook: updated };
                } catch (err) {
                    await revalidateOne(webhook.id);
                    return { refusal: webhookRefusal(err, t('failed')) };
                }
            },
            /** "Replace secret": the new secret to show once, or the refusal. */
            async replaceSecret(webhook: WebhookData): Promise<{ created: WebhookWithSecret } | { refusal: string }> {
                try {
                    const created = await apiSend<WebhookWithSecret>('POST', apiUrl(WEBHOOK_PATHS.secret(webhook.id)));
                    await revalidateOne(webhook.id);
                    return { created };
                } catch (err) {
                    return { refusal: webhookRefusal(err, t('failed')) };
                }
            },
            /** "Send test": one `webhook.test` delivery. */
            async sendTest(webhook: WebhookData): Promise<string | null> {
                try {
                    await apiSend('POST', apiUrl(WEBHOOK_PATHS.test(webhook.id)));
                    await revalidateOne(webhook.id);
                    return null;
                } catch (err) {
                    return webhookRefusal(err, t('failed'));
                }
            },
            /** "Send again" for one delivery. */
            async sendAgain(webhookId: string, deliveryId: string): Promise<string | null> {
                try {
                    await apiSend('POST', apiUrl(WEBHOOK_PATHS.sendAgain(deliveryId)));
                    await revalidateOne(webhookId);
                    return null;
                } catch (err) {
                    return webhookRefusal(err, t('failed'));
                }
            },
            /** "Send again" for every failed delivery in a window. */
            async sendFailedAgain(webhookId: string, window: { from: string; to: string }): Promise<{ queued: number } | { refusal: string }> {
                try {
                    const answer = await apiSend<{ queued: number }>('POST', apiUrl(WEBHOOK_PATHS.sendFailedAgain(webhookId)), window);
                    await revalidateOne(webhookId);
                    return answer;
                } catch (err) {
                    return { refusal: webhookRefusal(err, t('failed')) };
                }
            },
            remove,
        }),
        [apiUrl, revalidate, revalidateOne, remove, t],
    );
}
