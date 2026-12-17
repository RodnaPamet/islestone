'use client';

/**
 * Every read and write of the Automations page (sub-phase 5.1b; the map's
 * "The UI"), at the 5.1a and 5.1b routes' own paths (`AUTOMATION_PATHS`).
 * The rule reads hear the `automationRule` change notice; the execution log
 * is read again on an interval while it is shown (an execution has no notice:
 * one a second would flood the stream). Archiving a rule is held behind the
 * undo toast and sent from inside its action (`SITE_CONTRACTS`); every change
 * of a rule names its version (`If-Match`).
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useMemo } from 'react';
import { useSWRConfig } from 'swr';
import useSWRInfinite from 'swr/infinite';

import { useLiveRevalidate } from '@/components/live/live-updates';
import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import { ApiClientError, apiGet, apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import {
    AUTOMATION_PATHS,
    type AutomationAnalyticsData,
    type AutomationDryRunData,
    type AutomationExecutionData,
    type AutomationExecutionPage,
    type AutomationExecutionStatusName,
    type AutomationRuleData,
} from '@/lib/automation/types';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { WEBHOOK_PATHS } from '@/components/webhooks/data/use-webhooks';
import type { WebhookListResponse } from '@/lib/webhooks/types';

const RULE_KINDS = ['automationRule'] as const;
/** How often a shown execution log is read again (no notice carries an execution). */
export const EXECUTION_LOG_REFRESH_MS = 15_000;
export const EXECUTION_PAGE_SIZE = 50;

/** The refusal a person reads: the server's sentence, or `fallback`. */
export function automationRefusal(err: unknown, fallback: string): string {
    return err instanceof ApiClientError && err.reason ? err.reason : fallback;
}

/** The workspace's live rules (Draft, On and Off), read again on every rule notice. */
export function useAutomationRules() {
    useLiveRevalidate(RULE_KINDS, () => [AUTOMATION_PATHS.rules]);
    return useTenantSWR<{ items: AutomationRuleData[] }>(AUTOMATION_PATHS.rules, { keepPreviousData: true });
}

/**
 * The workspace's webhooks a "Call webhook" may name (5.1d, decision 659),
 * read only for a viewer who holds `integrations.manage` (the page's held
 * keys say so); anyone else reads none and sees "a webhook".
 */
export function useWebhookChoices(enabled: boolean) {
    return useTenantSWR<WebhookListResponse>(enabled ? WEBHOOK_PATHS.list : null);
}

/** One rule, read again when it changes. */
export function useAutomationRule(id: string | null) {
    const path = id ? AUTOMATION_PATHS.rule(id) : null;
    useLiveRevalidate(RULE_KINDS, (n) => (path && n.kind === 'automationRule' && n.id === id ? [`${path}$`] : null));
    return useTenantSWR<AutomationRuleData>(path);
}

/** A rule's newest executions (its sheet). */
export function useRuleExecutions(ruleId: string | null) {
    return useTenantSWR<AutomationExecutionPage>(ruleId ? AUTOMATION_PATHS.ruleExecutions(ruleId) : null, { refreshInterval: EXECUTION_LOG_REFRESH_MS });
}

export interface ExecutionLogFilters {
    ruleId?: string;
    status?: AutomationExecutionStatusName;
}

function executionLogPath(filters: ExecutionLogFilters, cursor: string | null): string {
    const params = new URLSearchParams({ limit: String(EXECUTION_PAGE_SIZE) });
    if (filters.ruleId) params.set('ruleId', filters.ruleId);
    if (filters.status) params.set('status', filters.status);
    if (cursor) params.set('cursor', cursor);
    return `${AUTOMATION_PATHS.executions}?${params.toString()}`;
}

/** The execution log, newest first, a page at a time ("Load more"). */
export function useExecutionLog(filters: ExecutionLogFilters) {
    const apiUrl = useTenantApiUrl();
    const getKey = useCallback(
        (index: number, previous: AutomationExecutionPage | null) => {
            if (index > 0 && (!previous || !previous.nextCursor)) return null;
            return apiUrl(executionLogPath(filters, index === 0 ? null : previous!.nextCursor));
        },
        [apiUrl, filters],
    );
    const swr = useSWRInfinite<AutomationExecutionPage, ApiClientError | Error>(getKey, (url: string) => apiGet<AutomationExecutionPage>(url), {
        revalidateFirstPage: true,
        revalidateOnFocus: true,
        refreshInterval: EXECUTION_LOG_REFRESH_MS,
    });
    const items = useMemo(() => (swr.data ?? []).flatMap((p) => p.items), [swr.data]);
    const hasMore = (swr.data?.[swr.data.length - 1]?.nextCursor ?? null) !== null;
    return { items, hasMore, loadMore: () => void swr.setSize(swr.size + 1), isLoading: swr.isLoading, error: swr.error, revalidate: () => void swr.mutate() };
}

/** One execution. */
export function useExecution(id: string | null) {
    return useTenantSWR<AutomationExecutionData>(id ? AUTOMATION_PATHS.execution(id) : null);
}

/** The executions of one cascade: its root and everything under it. */
export function useExecutionsOfRoot(rootId: string | null) {
    return useTenantSWR<AutomationExecutionPage>(rootId ? AUTOMATION_PATHS.executionsOfRoot(rootId) : null);
}

/** The Analytics tab, over a window of 7, 30 or 90 days. */
export function useAutomationAnalytics(days: number) {
    useLiveRevalidate(RULE_KINDS, () => ['/automation-analytics']);
    return useTenantSWR<AutomationAnalyticsData>(AUTOMATION_PATHS.analytics(days), { keepPreviousData: true });
}

/** The body a save sends (the builder's draft, parsed by the server against 5.1a's schemas). */
export interface RuleSaveBody {
    name: string;
    description: string | null;
    projectId?: string | null;
    triggerEvent: string;
    triggerFilter: unknown;
    conditions: Record<string, string[]> | null;
    actionType: AutomationRuleData['actionType'];
    actionConfig: unknown;
    nextRuleId: string | null;
    elseRuleId: string | null;
    nextRuleDelayMinutes: number;
    timeoutMinutes: number | null;
    priority: number;
    status: 'DRAFT' | 'ENABLED' | 'DISABLED';
}

/** The writes. Each read that can show the change is read again after it. */
export function useAutomationWrites() {
    const apiUrl = useTenantApiUrl();
    const { mutate } = useSWRConfig();
    const triggerUndo = useToastWithUndo();
    const toast = useToast();
    const t = useTranslations('automations.writes');

    const revalidate = useCallback(() => {
        const roots = [apiUrl(AUTOMATION_PATHS.rules), apiUrl(AUTOMATION_PATHS.executions), apiUrl('/automation-analytics')];
        return mutate((key) => typeof key === 'string' && roots.some((r) => key === r || key.startsWith(`${r}?`) || key.startsWith(`${r}/`)));
    }, [apiUrl, mutate]);

    const archive = useCallback(
        (rule: Pick<AutomationRuleData, 'id' | 'name' | 'version'>, onGone?: () => void) => {
            triggerUndo({
                message: t('archivedToast', { name: rule.name }),
                undoMessage: t('undo'),
                action: () => apiSend('DELETE', apiUrl(AUTOMATION_PATHS.rule(rule.id)), undefined, { ifMatch: rule.version }),
                onCommit: () => {
                    void revalidate();
                    onGone?.();
                },
                onError: (err) => {
                    void revalidate();
                    toast.error(automationRefusal(err, t('failed')));
                },
            });
        },
        [apiUrl, revalidate, toast, triggerUndo, t],
    );

    return useMemo(
        () => ({
            revalidate,
            archive,
            create: async (body: RuleSaveBody) => {
                const created = await apiSend<AutomationRuleData>('POST', apiUrl(AUTOMATION_PATHS.rules), body);
                await revalidate();
                return created;
            },
            update: async (rule: Pick<AutomationRuleData, 'id' | 'version'>, body: Partial<RuleSaveBody>) => {
                const saved = await apiSend<AutomationRuleData>('PATCH', apiUrl(AUTOMATION_PATHS.rule(rule.id)), body, { ifMatch: rule.version });
                await mutate(apiUrl(AUTOMATION_PATHS.rule(rule.id)), saved, { revalidate: false });
                await revalidate();
                return saved;
            },
            /** Turn On (which also takes a held rule off hold) or Off. */
            setStatus: async (rule: Pick<AutomationRuleData, 'id' | 'version'>, status: 'ENABLED' | 'DISABLED') => {
                const saved = await apiSend<AutomationRuleData>('PATCH', apiUrl(AUTOMATION_PATHS.rule(rule.id)), { status }, { ifMatch: rule.version });
                await mutate(apiUrl(AUTOMATION_PATHS.rule(rule.id)), saved, { revalidate: false });
                await revalidate();
                return saved;
            },
            /** "Run again" on an earlier execution's event (decision 623). */
            runAgain: async (ruleId: string, executionId: string) => {
                await apiSend('POST', apiUrl(AUTOMATION_PATHS.reTrigger(ruleId)), { executionId });
                await revalidate();
            },
            /** "Run now" on a work item. */
            runNow: async (ruleId: string, workItemId: string) => {
                await apiSend('POST', apiUrl(AUTOMATION_PATHS.reTrigger(ruleId)), { workItemId });
                await revalidate();
            },
            /** Cancel an execution not yet finished. */
            cancel: async (executionId: string) => {
                const saved = await apiSend<AutomationExecutionData>('PATCH', apiUrl(AUTOMATION_PATHS.execution(executionId)), { status: 'CANCELLED' });
                await mutate(apiUrl(AUTOMATION_PATHS.execution(executionId)), saved, { revalidate: false });
                await revalidate();
                return saved;
            },
            /** "Test": what the rule would do; writes nothing. */
            dryRun: (ruleId: string, body: { workItemId?: string; executionId?: string }) => apiSend<AutomationDryRunData>('POST', apiUrl(AUTOMATION_PATHS.dryRun(ruleId)), body),
        }),
        [apiUrl, archive, mutate, revalidate],
    );
}
