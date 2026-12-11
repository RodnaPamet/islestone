/**
 * The Automations page's Analytics tab (sub-phase 5.1b; the map's "The UI").
 * Copied from inflect-compliance's `src/app-layer/usecases/automation-analytics.ts`
 * (BUSL-1.1, PROVENANCE.md) and adapted: Islestone's execution statuses and
 * failure codes, no SLA or agent fields, the slowest rules from each
 * execution's own start and finish, and rates over finished executions only
 * (Succeeded and Failed; Skipped is neutral, the map's rule 6).
 *
 * Read under `automations.view`; ids, codes, counts and times only (never a
 * payload or an outcome). Computed on every read, never stored.
 */
import { runInTenantContext } from '@/lib/db-context';
import type { AutomationAnalyticsData } from '@/lib/automation/types';

import { assertCanReadAutomations } from '../policies/automation.policies';
import { AutomationExecutionRepository } from '../repositories/AutomationExecutionRepository';
import { AutomationRuleRepository } from '../repositories/AutomationRuleRepository';
import type { RequestContext } from '../types';

/** At most this many executions are read; a busier window says so (`truncated`). */
export const AUTOMATION_ANALYTICS_MAX_ROWS = 5_000;

const DAY_MS = 86_400_000;

type WindowRow = { ruleId: string; status: string; failureReason: string | null; startedAt: Date | null; finishedAt: Date | null; createdAt: Date };

/** The pure part: the figures from the window's rows (property-free, unit-tested). */
export function summariseExecutions(rows: readonly WindowRow[]): Omit<AutomationAnalyticsData, 'windowDays' | 'totalRules' | 'enabledRules' | 'heldRules' | 'truncated' | 'topRules' | 'slowestRules'> & {
    perRule: Map<string, { count: number; failed: number; succeeded: number; durationMs: number; finished: number }>;
} {
    const days = new Map<string, { succeeded: number; failed: number; skipped: number; other: number }>();
    const perRule = new Map<string, { count: number; failed: number; succeeded: number; durationMs: number; finished: number }>();
    const reasons = new Map<string, number>();
    let succeeded = 0;
    let failed = 0;
    for (const row of rows) {
        const date = row.createdAt.toISOString().slice(0, 10);
        const day = days.get(date) ?? { succeeded: 0, failed: 0, skipped: 0, other: 0 };
        const rule = perRule.get(row.ruleId) ?? { count: 0, failed: 0, succeeded: 0, durationMs: 0, finished: 0 };
        rule.count += 1;
        if (row.status === 'SUCCEEDED') {
            day.succeeded += 1;
            rule.succeeded += 1;
            succeeded += 1;
        } else if (row.status === 'FAILED' || row.status === 'TIMED_OUT') {
            day.failed += 1;
            rule.failed += 1;
            if (row.status === 'FAILED') failed += 1;
        } else if (row.status === 'SKIPPED') day.skipped += 1;
        else day.other += 1;
        if ((row.status === 'SUCCEEDED' || row.status === 'FAILED') && row.startedAt && row.finishedAt) {
            rule.durationMs += Math.max(0, row.finishedAt.getTime() - row.startedAt.getTime());
            rule.finished += 1;
        }
        const code = row.failureReason ?? (row.status === 'TIMED_OUT' ? 'TIMED_OUT' : null);
        if (code) reasons.set(code, (reasons.get(code) ?? 0) + 1);
        days.set(date, day);
        perRule.set(row.ruleId, rule);
    }
    const finishedExecutions = succeeded + failed;
    const pct = (n: number) => (finishedExecutions === 0 ? null : Math.round((n / finishedExecutions) * 1000) / 10);
    return {
        executions: [...days.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([date, v]) => ({ date, ...v })),
        reasons: [...reasons.entries()]
            .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
            .slice(0, 10)
            .map(([code, count]) => ({ code, count })),
        totalExecutions: rows.length,
        finishedExecutions,
        successRate: pct(succeeded),
        failureRate: pct(failed),
        perRule,
    };
}

export async function getAutomationAnalytics(ctx: RequestContext, windowDays: number, now: Date = new Date()): Promise<AutomationAnalyticsData> {
    assertCanReadAutomations(ctx);
    const since = new Date(now.getTime() - windowDays * DAY_MS);
    return runInTenantContext(ctx, async (db) => {
        const [rows, counts] = await Promise.all([
            AutomationExecutionRepository.inWindow(db, ctx.tenantId, since, AUTOMATION_ANALYTICS_MAX_ROWS + 1),
            AutomationRuleRepository.counts(db, ctx.tenantId),
        ]);
        const truncated = rows.length > AUTOMATION_ANALYTICS_MAX_ROWS;
        const { perRule, ...summary } = summariseExecutions(rows.slice(0, AUTOMATION_ANALYTICS_MAX_ROWS));
        const top = [...perRule.entries()].sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1)).slice(0, 10);
        const slow = [...perRule.entries()]
            .filter(([, v]) => v.finished > 0)
            .sort((a, b) => b[1].durationMs / b[1].finished - a[1].durationMs / a[1].finished || (a[0] < b[0] ? -1 : 1))
            .slice(0, 5);
        const names = new Map((await AutomationRuleRepository.namesByIds(db, ctx.tenantId, [...new Set([...top, ...slow].map(([id]) => id))])).map((r) => [r.id, r.name]));
        return {
            windowDays,
            totalRules: counts.total,
            enabledRules: counts.enabled,
            heldRules: counts.held,
            ...summary,
            topRules: top.map(([ruleId, v]) => {
                const done = v.succeeded + v.failed;
                return { ruleId, name: names.get(ruleId) ?? null, count: v.count, failed: v.failed, successRate: done === 0 ? null : Math.round((v.succeeded / done) * 1000) / 10 };
            }),
            slowestRules: slow.map(([ruleId, v]) => ({ ruleId, name: names.get(ruleId) ?? null, averageMs: Math.round(v.durationMs / v.finished), finished: v.finished })),
            truncated,
        };
    });
}
