/**
 * The job of an electrical design's documentation pack PDF (sub-phase 4.6g;
 * owner decisions 408 and 417; the 4.6 map's "Outputs (decision 408)").
 *
 * `electrical-pack-pdf` (on demand, from `POST /pages/:pageId/electrical-pdf`):
 * re-resolves the person who asked (`resolveMemberContext`; one who left is a
 * refusal, never a fallback to the system user), renders and files the PDF as
 * them (`renderElectricalPackPdf`), then queues 4.4's `file-check`. One
 * attempt: a failure files nothing and the person may ask again.
 *
 * Written fresh for Islestone.
 */
import { resolveMemberContext } from '../context-system';
import { renderElectricalPackPdf, type ElectricalPackPdfOutcome } from '../usecases/electrical-pack-pdf-render';
import { enqueue } from './queue';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';

export type ElectricalPackPdfJobOutcome = ElectricalPackPdfOutcome['outcome'] | 'REQUESTER_GONE';

export async function processElectricalPackPdf(payload: { tenantId: string; pageId: string; requestedByUserId: string }): Promise<ElectricalPackPdfJobOutcome> {
    return runJob('electrical-pack-pdf', async () => {
        const ctx = await resolveMemberContext({ tenantId: payload.tenantId, userId: payload.requestedByUserId, job: 'electrical-pack-pdf', discriminator: payload.pageId });
        if (!ctx) {
            logger.info('electrical pack PDF refused: the person who asked is no longer an active member', { component: 'electrical', pageId: payload.pageId });
            return 'REQUESTER_GONE' as const;
        }
        const r = await renderElectricalPackPdf(ctx, payload.pageId);
        if (r.outcome === 'FILED') await enqueue('file-check', { tenantId: payload.tenantId, uploadId: r.uploadId });
        return r.outcome;
    });
}
