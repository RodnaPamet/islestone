/**
 * An electrical design canvas's documentation pack PDF (sub-phase 4.6g;
 * owner decisions 408 and 417; `docs/electrical.md`, "The documentation pack
 * and its PDF").
 *
 *   - `GET` (`pages.view`): the live PDF as the page's files read it, whether
 *     the drawing was stored after it, and whether the caller may ask for one,
 *     asked on the server.
 *   - `POST` (`pages.edit`): a person asks for the PDF; it is rendered in the
 *     worker as them (`electrical-pack-pdf`), at most once a page a minute,
 *     and filed on the page through 4.4's file check.
 */
import type { NextRequest } from 'next/server';

import { scheduledJobId } from '@/app-layer/jobs/fan-out';
import { enqueue } from '@/app-layer/jobs/queue';
import { getElectricalPackPdf, requestElectricalPackPdf } from '@/app-layer/usecases/electrical-pack-pdf';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

/** One render a page a minute: a second ask within the minute is the same job. */
const REQUEST_WINDOW_MS = 60_000;

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string }>('pages.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await getElectricalPackPdf(ctx, params.pageId));
    }),
);

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string }>('pages.edit', async (_req: NextRequest, { params }, ctx) => {
        const requested = await requestElectricalPackPdf(ctx, params.pageId);
        const window = Math.floor(Date.now() / REQUEST_WINDOW_MS) * REQUEST_WINDOW_MS;
        await enqueue(
            'electrical-pack-pdf',
            { tenantId: ctx.tenantId, pageId: requested.pageId, requestedByUserId: ctx.userId },
            { jobId: scheduledJobId('electrical-pack-pdf', requested.pageId, window) },
        );
        return jsonResponse(requested, { status: 202 });
    }),
);
