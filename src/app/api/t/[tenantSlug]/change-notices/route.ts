/**
 * `GET /api/t/:slug/change-notices`: the change-notice stream (sub-phase
 * 4.3a; ADR 0005 §4; owner decisions 424 to 426, 437 and 439).
 *
 * Server-Sent Events, one per tab per workspace: the content-free notices of
 * the workspace in the URL that the caller may read, filtered per notice
 * (`noticeReaches`). No permission key: it is the caller's own stream, as the
 * bell's was (the matrix's `SELF`), and a guest receives only its own
 * `notification` and `access` notices. `getTenantCtx` refuses a caller who
 * is not a member of `:slug`, behind the edge's membership, MFA and read-tier
 * gates; an API key or an agent is refused 403, a session that names no
 * sign-in session 401. Over a cap (10 per person per workspace, 500 per
 * workspace, 2,000 per process) the connect is a 429 with `Retry-After`.
 *
 * The response holds no database connection while open. It ends with
 * `event: end` and a reason: `access` (an `access` notice or the 60-second
 * re-check), `renew` (24 hours), `restart` (the process is shutting down).
 */
import type { NextRequest } from 'next/server';

import { getTenantCtx } from '@/app-layer/context';
import { attachChangeNoticeStream, reconnectDelayMs } from '@/app-layer/live/change-notice-hub';
import { assertCanRead } from '@/app-layer/policies/common';
import { openChangeNoticeStream } from '@/app-layer/usecases/change-notice-stream';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { streamCapRefusal } from '@/lib/live/open-notice-streams';
import { sseResponse } from '@/lib/live/sse-response';
import { recordLiveRefusal } from '@/lib/observability/metrics';
import { currentSessionClaimsOf } from '@/lib/security/session-tracker';

// Node, not Edge, and never cached: a long-lived response in the process
// that holds the subscriber.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Seconds a refused connect is told to wait. */
const CAP_RETRY_AFTER_SECONDS = 30;

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: { params: Promise<{ tenantSlug: string }> }) => {
    const ctx = await getTenantCtx(await params, req);
    assertCanRead(ctx);
    const holder = openChangeNoticeStream(ctx, ctx.apiKeyId ? null : await currentSessionClaimsOf(req));
    const refusal = streamCapRefusal(ctx.tenantId, ctx.userId);
    if (refusal) {
        recordLiveRefusal(refusal);
        return jsonResponse(
            { error: { code: 'RATE_LIMITED', message: 'Too many open change-notice streams.', details: { reason: 'STREAM_CAP', cap: refusal } } },
            { status: 429, headers: { 'Retry-After': String(CAP_RETRY_AFTER_SECONDS), 'Cache-Control': 'no-store' } },
        );
    }
    return sseResponse({
        signal: req.signal,
        retryMs: reconnectDelayMs(),
        open: (channel) => attachChangeNoticeStream(ctx.tenantId, holder, channel),
    });
});
