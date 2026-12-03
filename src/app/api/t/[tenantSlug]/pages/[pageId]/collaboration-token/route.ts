/**
 * Mint a page's collaboration token (sub-phase 4.1b; ADR 0005 §6.2; ADR 0015
 * §9). Key: `pages.view`. The editor's provider presents it to the
 * collaboration server when it connects and every 45 seconds after; it binds
 * the caller's sign-in session (read from the request's own session cookie,
 * never from the body), the page and the access level, and lives 60 seconds.
 * A page the caller cannot read is a 404.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { currentSessionClaimsOf } from '@/lib/security/session-tracker';
import { mintCollaborationToken } from '@/app-layer/usecases/page-collaboration';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string }>('pages.view', async (req: NextRequest, { params }, ctx) => {
        const minted = await mintCollaborationToken(ctx, params.pageId, await currentSessionClaimsOf(req));
        return jsonResponse(minted, { headers: { 'Cache-Control': 'no-store' } });
    }),
);
