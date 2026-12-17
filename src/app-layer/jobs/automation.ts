/**
 * The automation jobs (sub-phase 5.1a; docs/porting/maps/5.1.md, "Jobs";
 * owner decisions 621 to 623 and 628):
 *
 *   - `automation-event-dispatch` (on demand): one committed event against
 *     the workspace's rules (`engine.ts`).
 *   - `automation-rule-chain-dispatch` (on demand): a Next or Otherwise rule.
 *   - `automation-watchdog` (every 5 minutes): RUNNING past the rule's
 *     timeout (15 minutes without one) is `TIMED_OUT`; PENDING nobody claimed
 *     in 30 minutes is `FAILED` `NEVER_STARTED`. The source's `sla-monitor`,
 *     renamed (the map's rule 9).
 *   - `automation-execution-purge` (03:35 UTC): executions older than 90 days
 *     and the hours' counts older than two days, one counts-only
 *     `AUTOMATION_EXECUTIONS_PURGED` per workspace (decision 628).
 *
 * Every one acts as the workspace's system user (decision 617). Written for
 * Islestone after inflect-compliance's `automation-event-dispatch.ts` and
 * `sla-monitor.ts` at 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1):
 * the run-job shape and the claim-then-settle idea kept.
 */
import { buildTenantSystemJobContext } from '../context-system';
import { dispatchAutomationEvent, dispatchChainedRule, type DispatchResult, type RunOutcome } from '../automation/engine';
import { logEvent } from '../events/audit';
import { queueWebhookDeliveriesForEvent } from '../usecases/webhook-delivery';
import { AutomationExecutionRepository, AutomationUsageRepository } from '../repositories/AutomationExecutionRepository';
import type { AutomationEventDispatchPayload, AutomationRuleChainDispatchPayload } from './types';
import { runInTenantContext } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { recordAutomationExecution } from '@/lib/observability/business-metrics';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';

/** A RUNNING execution's timeout when its rule names none (the map's "Loops, floods and failing actions"). */
export const AUTOMATION_DEFAULT_TIMEOUT_MINUTES = 15;
/** A PENDING execution nobody claimed in this long never started. */
export const AUTOMATION_UNCLAIMED_MINUTES = 30;
/** How long the execution log is kept (decision 628). */
export const AUTOMATION_EXECUTION_RETENTION_DAYS = 90;
/** The executions one watchdog pass settles per workspace and kind. */
const WATCHDOG_PAGE = 200;
/** The executions one purge statement deletes. */
const PURGE_PAGE = 1_000;
/** At most this many purge pages per workspace and run. */
const PURGE_PAGES_PER_RUN = 100;

/**
 * One committed event: the workspace's rules on it, then (5.2c) its webhook
 * deliveries, each idempotent by its key, so a retried job writes nothing
 * twice. A rule's "Run again" or "Run now" names one rule and queues no
 * delivery (`queueWebhookDeliveriesForEvent`).
 */
export async function processAutomationEventDispatch(payload: AutomationEventDispatchPayload): Promise<DispatchResult> {
    return runJob('automation-event-dispatch', async () => {
        const result = await dispatchAutomationEvent(payload);
        await queueWebhookDeliveriesForEvent(payload);
        return result;
    });
}

export async function processAutomationRuleChainDispatch(payload: AutomationRuleChainDispatchPayload): Promise<RunOutcome | null> {
    return runJob('automation-rule-chain-dispatch', () => dispatchChainedRule(payload));
}

async function tenantsWith(where: 'overdue' | 'old', before: Date, tenantId: string | undefined): Promise<string[]> {
    return runWithoutRls({ reason: 'cross-tenant-sweep' }, async (db) => {
        const rows = await db.automationExecution.groupBy({
            by: ['tenantId'],
            where: {
                tenant: { deletedAt: null },
                ...(tenantId ? { tenantId } : {}),
                ...(where === 'overdue' ? { status: { in: ['PENDING', 'RUNNING'] }, createdAt: { lt: before } } : { createdAt: { lt: before } }),
            },
        });
        return rows.map((r) => r.tenantId).sort();
    });
}

export interface AutomationWatchdogResult {
    tenants: number;
    timedOut: number;
    neverStarted: number;
}

export async function processAutomationWatchdog(options: { tenantId?: string; now?: Date } = {}): Promise<AutomationWatchdogResult> {
    return runJob('automation-watchdog', async () => {
        const now = options.now ?? new Date();
        // The earliest a row can be overdue: started more than a minute ago (the shortest timeout).
        const tenantIds = await tenantsWith('overdue', new Date(now.getTime() - 60_000), options.tenantId);
        const result: AutomationWatchdogResult = { tenants: 0, timedOut: 0, neverStarted: 0 };
        for (const tenantId of tenantIds) {
            const ctx = await buildTenantSystemJobContext({ tenantId, job: 'automation-watchdog' });
            const r = await runInTenantContext(ctx, async (db) => {
                let timedOut = 0;
                let neverStarted = 0;
                const running = await AutomationExecutionRepository.runningSince(db, tenantId, new Date(now.getTime() - 60_000), WATCHDOG_PAGE);
                for (const row of running) {
                    const minutes = row.rule.timeoutMinutes ?? AUTOMATION_DEFAULT_TIMEOUT_MINUTES;
                    if (!row.startedAt || now.getTime() - row.startedAt.getTime() < minutes * 60_000) continue;
                    // guardrail-allow: n+1 — one conditional settle per overdue execution, at most WATCHDOG_PAGE.
                    if (await AutomationExecutionRepository.settle(db, tenantId, row.id, 'TIMED_OUT', { failureReason: 'TIMED_OUT' }, now)) timedOut++;
                }
                const pending = await AutomationExecutionRepository.pendingSince(db, tenantId, new Date(now.getTime() - AUTOMATION_UNCLAIMED_MINUTES * 60_000), WATCHDOG_PAGE);
                for (const row of pending) {
                    // guardrail-allow: n+1 — one conditional write per unclaimed execution, at most WATCHDOG_PAGE.
                    if (await AutomationExecutionRepository.failUnclaimed(db, tenantId, row.id, 'NEVER_STARTED', now)) neverStarted++;
                }
                return { timedOut, neverStarted };
            });
            for (let i = 0; i < r.timedOut; i++) recordAutomationExecution({ status: 'TIMED_OUT', reason: 'TIMED_OUT', triggeredBy: 'WATCHDOG' });
            for (let i = 0; i < r.neverStarted; i++) recordAutomationExecution({ status: 'FAILED', reason: 'NEVER_STARTED', triggeredBy: 'WATCHDOG' });
            result.tenants += 1;
            result.timedOut += r.timedOut;
            result.neverStarted += r.neverStarted;
        }
        if (result.timedOut + result.neverStarted > 0) logger.info('automation watchdog settled executions', { component: 'automation', ...result });
        return result;
    });
}

export interface AutomationExecutionPurgeResult {
    tenants: number;
    executions: number;
    usageRows: number;
}

export async function processAutomationExecutionPurge(options: { tenantId?: string; now?: Date } = {}): Promise<AutomationExecutionPurgeResult> {
    return runJob('automation-execution-purge', async () => {
        const now = options.now ?? new Date();
        const before = new Date(now.getTime() - AUTOMATION_EXECUTION_RETENTION_DAYS * 86_400_000);
        const usageBefore = new Date(now.getTime() - 2 * 86_400_000);
        const tenantIds = await tenantsWith('old', before, options.tenantId);
        const result: AutomationExecutionPurgeResult = { tenants: 0, executions: 0, usageRows: 0 };
        for (const tenantId of tenantIds) {
            const ctx = await buildTenantSystemJobContext({ tenantId, job: 'automation-execution-purge' });
            let executions = 0;
            for (let page = 0; page < PURGE_PAGES_PER_RUN; page++) {
                // guardrail-allow: n+1 — a bounded drain, one committed page at a time.
                const n = await runInTenantContext(ctx, (db) => AutomationExecutionRepository.purgePage(db, tenantId, before, PURGE_PAGE));
                executions += n;
                if (n < PURGE_PAGE) break;
            }
            const usageRows = await runInTenantContext(ctx, async (db) => {
                const n = await AutomationUsageRepository.purgeBefore(db, tenantId, usageBefore);
                if (executions > 0) {
                    await logEvent(db, ctx, {
                        action: 'AUTOMATION_EXECUTIONS_PURGED',
                        entityType: 'Tenant',
                        entityId: tenantId,
                        details: `Purged ${executions} automation executions older than ${AUTOMATION_EXECUTION_RETENTION_DAYS} days`,
                        detailsJson: { category: 'data_lifecycle', operation: 'purged', model: 'AutomationExecution', recordCount: executions },
                        metadata: { executions, retentionDays: AUTOMATION_EXECUTION_RETENTION_DAYS },
                    });
                }
                return n;
            });
            result.tenants += 1;
            result.executions += executions;
            result.usageRows += usageRows;
        }
        logger.info('automation execution purge finished', { component: 'jobs', ...result });
        return result;
    });
}
