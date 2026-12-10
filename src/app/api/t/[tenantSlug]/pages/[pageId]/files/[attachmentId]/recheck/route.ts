/**
 * Ask for a re-check of a page's or a page comment's held file (sub-phase 4.4c; owner decision
 * 462): anyone who sees the file, a person's act. `pages.view`; the usecase reads
 * the file under its parent's view rule and queues `file-recheck` once per
 * file and hour.
 */
import type { NextRequest } from 'next/server';

import { scheduledJobId } from '@/app-layer/jobs/fan-out';
import { enqueue } from '@/app-layer/jobs/queue';
import { requestFileRecheck } from '@/app-layer/usecases/file-allow';
import { pageFileReads } from '@/app-layer/usecases/page-attachment';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string; attachmentId: string }>('pages.view', async (_req: NextRequest, { params }, ctx) => {
        const outcome = await requestFileRecheck(ctx, params.attachmentId, {
            scope: pageFileReads(params.pageId),
            enqueueRecheck: async ({ storedFileId, attachmentId, hour }) => {
                await enqueue(
                    'file-recheck',
                    { tenantId: ctx.tenantId, storedFileId, attachmentId, requestedByUserId: ctx.userId },
                    { jobId: scheduledJobId('file-recheck', storedFileId, hour) },
                );
            },
        });
        return jsonResponse(outcome, { status: 202 });
    }),
);
