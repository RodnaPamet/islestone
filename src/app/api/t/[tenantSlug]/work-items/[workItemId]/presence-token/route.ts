/**
 * Mint an item's presence token (sub-phase 4.3c; owner decision 434; ADR 0005
 * §5 R1). Key: `work_items.view`. The item's detail presents it to the
 * collaboration server when it joins the item's presence room and every 45
 * seconds after; it binds the caller's sign-in session (read from the
 * request's own session cookie, never from the body), the workspace and the
 * item, is always `read`, and lives 60 seconds. An item the caller cannot
 * read is a 404.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { currentSessionClaimsOf } from '@/lib/security/session-tracker';
import { mintPresenceToken } from '@/app-layer/usecases/work-item-presence';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; workItemId: string }>('work_items.view', async (req: NextRequest, { params }, ctx) => {
        const minted = await mintPresenceToken(ctx, params.workItemId, await currentSessionClaimsOf(req));
        return jsonResponse(minted, { headers: { 'Cache-Control': 'no-store' } });
    }),
);
