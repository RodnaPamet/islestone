/**
 * Ask for a re-check of an item's or an item comment's held file (sub-phase 4.4c; owner decision
 * 462): anyone who sees the file, a person's act. `work_items.view`; the usecase reads
 * the file under its parent's view rule and queues `file-recheck` once per
 * file and hour.
 */
import type { NextRequest } from 'next/server';

import { scheduledJobId } from '@/app-layer/jobs/fan-out';
import { enqueue } from '@/app-layer/jobs/queue';
import { requestFileRecheck } from '@/app-layer/usecases/file-allow';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; attachmentId: string }>('work_items.view', async (_req: NextRequest, { params }, ctx) => {
        const outcome = await requestFileRecheck(ctx, params.attachmentId, {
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
