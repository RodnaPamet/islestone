/**
 * The jobs of a completed checklist record's PDF and its sending (sub-phase
 * 4.5c; docs/porting/maps/4.5.md, "Jobs"; owner decisions 474 and 475).
 *
 *   - `checklist-record-pdf` (on demand): renders and files one record's PDF
 *     (`renderChecklistRecordPdf`) as the workspace's system user, then
 *     queues 4.4's `file-check` for it. A failed render queues its own retry
 *     after 1, 5 and 30 minutes, then hourly for a day; the sweep is the
 *     backstop.
 *   - `checklist-record-pdf-sweep` (every 15 minutes): completed records with
 *     no PDF 10 minutes after their completion, and the one re-render of a
 *     PDF whose check could not finish and that no Owner allowed, within
 *     `PDF_SWEEP_WINDOW_MS` (a day and an hour); nothing without a store.
 *   - `checklist-record-send` (on demand, when the PDF's check ended): the
 *     bells and the emails (`sendChecklistRecordCompleted`), once.
 *
 * No job records, signs, moves or completes anything: each writes only the
 * PDF's file rows, the bells, the outbox rows and their audit entries.
 *
 * Written fresh for Islestone.
 */
import { buildTenantSystemJobContext } from '../context-system';
import { ChecklistRecordRepository, PDF_SWEEP_WINDOW_MS } from '../repositories/ChecklistRecordRepository';
import { renderChecklistRecordPdf } from '../usecases/checklist-record-pdf';
import { sendChecklistRecordCompleted } from '../usecases/checklist-record-send';
import { enqueue } from './queue';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { configuredStorageName } from '@/lib/storage';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';

/** The waits before each retry of a failed render: 1, 5 and 30 minutes, then hourly until a day has passed. */
export const PDF_RETRY_DELAYS_MS: readonly number[] = (() => {
    const out = [60_000, 5 * 60_000, 30 * 60_000];
    let total = out.reduce((a, b) => a + b, 0);
    while (total + 3_600_000 <= 24 * 3_600_000) {
        out.push(3_600_000);
        total += 3_600_000;
    }
    return out;
})();

/** A completed record with no PDF this long after its completion is queued by the sweep. */
export const PDF_UNFILED_AFTER_MS = 10 * 60 * 1000;

export type ChecklistRecordPdfJobOutcome = 'FILED' | 'FILED_ALREADY' | 'NOT_COMPLETED' | 'NOT_FOUND' | 'NO_STORE' | 'NOT_DUE' | 'RETRY' | 'GAVE_UP' | 'LEFT_TO_SWEEP';

/**
 * One render. A failure queues its own retry, unless the sweep queued this
 * run: the next quarter hour's sweep is then the retry, so a record that
 * keeps failing has one chain of retries and the sweep's runs, never a new
 * chain each quarter hour.
 */
export async function processChecklistRecordPdf(payload: { tenantId: string; recordId: string; attempt?: number; rerender?: boolean; fromSweep?: boolean }): Promise<ChecklistRecordPdfJobOutcome> {
    return runJob('checklist-record-pdf', async () => {
        const ctx = await buildTenantSystemJobContext({ tenantId: payload.tenantId, job: 'checklist-record-pdf' });
        try {
            const r = await renderChecklistRecordPdf(ctx, payload.recordId, { rerender: payload.rerender === true });
            if (r.outcome === 'FILED') await enqueue('file-check', { tenantId: payload.tenantId, uploadId: r.uploadId });
            return r.outcome;
        } catch (err) {
            const attempt = payload.attempt ?? 0;
            const delay = payload.fromSweep ? undefined : PDF_RETRY_DELAYS_MS[attempt];
            logger.warn('checklist record PDF failed', { component: 'checklists', recordId: payload.recordId, attempt, error: err instanceof Error ? err.name : 'unknown', retry: delay !== undefined });
            if (payload.fromSweep) return 'LEFT_TO_SWEEP';
            if (delay === undefined) return 'GAVE_UP';
            await enqueue('checklist-record-pdf', { tenantId: payload.tenantId, recordId: payload.recordId, attempt: attempt + 1, rerender: payload.rerender }, { delay });
            return 'RETRY';
        }
    });
}

export interface ChecklistRecordPdfSweepResult {
    queued: number;
    rerenders: number;
}

export async function processChecklistRecordPdfSweep(options: { tenantId?: string; now?: Date } = {}): Promise<ChecklistRecordPdfSweepResult> {
    return runJob('checklist-record-pdf-sweep', async () => {
        // No store: no PDF can be filed, and nothing is queued for nothing.
        if (!configuredStorageName()) return { queued: 0, rerenders: 0 };
        const now = options.now ?? new Date();
        const due = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) =>
            ChecklistRecordRepository.pdfSweepPage(db, new Date(now.getTime() - PDF_UNFILED_AFTER_MS), new Date(now.getTime() - PDF_SWEEP_WINDOW_MS)),
        );
        const seen = new Set<string>();
        const result: ChecklistRecordPdfSweepResult = { queued: 0, rerenders: 0 };
        for (const row of due) {
            if (seen.has(row.recordId) || (options.tenantId && row.tenantId !== options.tenantId)) continue;
            seen.add(row.recordId);
            // guardrail-allow: n+1 — one enqueue per due record, bounded by the sweep's two pages.
            await enqueue('checklist-record-pdf', { tenantId: row.tenantId, recordId: row.recordId, fromSweep: true, ...(row.rerender ? { rerender: true } : {}) });
            result.queued += 1;
            if (row.rerender) result.rerenders += 1;
        }
        logger.info('checklist record PDF sweep finished', { component: 'jobs', ...result });
        return result;
    });
}

export async function processChecklistRecordSend(payload: { tenantId: string; recordId: string }): Promise<string> {
    return runJob('checklist-record-send', async () => {
        const ctx = await buildTenantSystemJobContext({ tenantId: payload.tenantId, job: 'checklist-record-send' });
        const r = await sendChecklistRecordCompleted(ctx, payload.recordId);
        return r.outcome;
    });
}
