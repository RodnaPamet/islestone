/**
 * The checklist record PDF job's retries (sub-phase 4.5c; docs/porting/maps/
 * 4.5.md, "The PDF": "A failed render retries (1, 5 and 30 minutes, then
 * hourly for a day)"): a filed PDF queues its file check; a failed render
 * queues its own next attempt after the next wait, until a day has passed;
 * a run the sweep queued leaves the retry to the next sweep, so a record that
 * keeps failing never gathers a new chain of retries each quarter hour.
 */
jest.mock('@/app-layer/jobs/queue', () => ({ enqueue: jest.fn(async () => ({ id: 'job' })) }));
jest.mock('@/app-layer/usecases/checklist-record-pdf', () => ({ renderChecklistRecordPdf: jest.fn() }));
jest.mock('@/app-layer/usecases/checklist-record-send', () => ({ sendChecklistRecordCompleted: jest.fn() }));
jest.mock('@/app-layer/context-system', () => ({
    buildTenantSystemJobContext: jest.fn(async ({ tenantId }: { tenantId: string }) => ({ tenantId, userId: `sys_${tenantId}`, requestId: 'r' })),
}));

import { PDF_RETRY_DELAYS_MS, processChecklistRecordPdf } from '@/app-layer/jobs/checklist-records';
import { enqueue } from '@/app-layer/jobs/queue';
import { renderChecklistRecordPdf } from '@/app-layer/usecases/checklist-record-pdf';

const enqueued = enqueue as unknown as jest.Mock;
const render = renderChecklistRecordPdf as unknown as jest.Mock;

beforeEach(() => {
    enqueued.mockClear();
    render.mockReset();
});

describe('the retry waits', () => {
    it('are 1, 5 and 30 minutes, then hourly, all within a day', () => {
        expect(PDF_RETRY_DELAYS_MS.slice(0, 4)).toEqual([60_000, 300_000, 1_800_000, 3_600_000]);
        expect(PDF_RETRY_DELAYS_MS.slice(3).every((d) => d === 3_600_000)).toBe(true);
        const total = PDF_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
        expect(total).toBeLessThanOrEqual(24 * 3_600_000);
        expect(total + 3_600_000).toBeGreaterThan(24 * 3_600_000);
    });
});

describe('checklist-record-pdf', () => {
    it("queues the PDF's file check once filed", async () => {
        render.mockResolvedValue({ outcome: 'FILED', uploadId: 'up-1', attachmentId: 'att-1', bytes: 10 });
        expect(await processChecklistRecordPdf({ tenantId: 't', recordId: 'r' })).toBe('FILED');
        expect(enqueued).toHaveBeenCalledWith('file-check', { tenantId: 't', uploadId: 'up-1' });
    });

    it('with no store, queues the send at once, without the PDF (owner decision 554)', async () => {
        render.mockResolvedValue({ outcome: 'NO_STORE' });
        expect(await processChecklistRecordPdf({ tenantId: 't', recordId: 'r' })).toBe('NO_STORE');
        expect(enqueued.mock.calls).toEqual([['checklist-record-send', { tenantId: 't', recordId: 'r' }]]);
    });

    it.each(['NOT_COMPLETED', 'NOT_FOUND', 'NOT_DUE'] as const)('queues no send when the render answers %s', async (outcome) => {
        render.mockResolvedValue({ outcome });
        expect(await processChecklistRecordPdf({ tenantId: 't', recordId: 'r' })).toBe(outcome);
        expect(enqueued).not.toHaveBeenCalled();
    });

    it('queues nothing when the record has its PDF already', async () => {
        render.mockResolvedValue({ outcome: 'FILED_ALREADY' });
        expect(await processChecklistRecordPdf({ tenantId: 't', recordId: 'r' })).toBe('FILED_ALREADY');
        expect(enqueued).not.toHaveBeenCalled();
    });

    it('a failed render queues its next attempt after the next wait, keeping a re-render a re-render', async () => {
        render.mockRejectedValue(new Error('store down'));
        expect(await processChecklistRecordPdf({ tenantId: 't', recordId: 'r', rerender: true })).toBe('RETRY');
        expect(enqueued).toHaveBeenCalledWith('checklist-record-pdf', { tenantId: 't', recordId: 'r', attempt: 1, rerender: true }, { delay: PDF_RETRY_DELAYS_MS[0] });
        enqueued.mockClear();
        expect(await processChecklistRecordPdf({ tenantId: 't', recordId: 'r', attempt: 3 })).toBe('RETRY');
        expect(enqueued).toHaveBeenCalledWith('checklist-record-pdf', { tenantId: 't', recordId: 'r', attempt: 4, rerender: undefined }, { delay: PDF_RETRY_DELAYS_MS[3] });
    });

    it('gives up after the last wait of the day', async () => {
        render.mockRejectedValue(new Error('broken'));
        expect(await processChecklistRecordPdf({ tenantId: 't', recordId: 'r', attempt: PDF_RETRY_DELAYS_MS.length })).toBe('GAVE_UP');
        expect(enqueued).not.toHaveBeenCalled();
    });

    it("a run the sweep queued leaves the retry to the next sweep", async () => {
        render.mockRejectedValue(new Error('broken'));
        expect(await processChecklistRecordPdf({ tenantId: 't', recordId: 'r', fromSweep: true })).toBe('LEFT_TO_SWEEP');
        expect(enqueued).not.toHaveBeenCalled();
    });
});
