/**
 * One automation rule (sub-phase 5.1a). GET reads it (`automations.view`);
 * PATCH changes it on the version named in `If-Match` (428 without, 409
 * `VERSION_CONFLICT` when it moved), turning it On or Off and taking a held
 * rule off hold; DELETE archives it (`automations.manage`). Archive is the
 * delete: no row is removed.
 */
import type { NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { requirePermission } from '@/lib/security/permission-middleware';
import { archiveAutomationRule, getAutomationRule, updateAutomationRule } from '@/app-layer/usecases/automation-rule';
import { UpdateAutomationRuleSchema } from '@/app-layer/schemas/automation.schemas';
import { parseJsonBody } from '@/lib/validation/route';

type Params = { tenantSlug: string; ruleId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('automations.view', async (_req: NextRequest, { params }, ctx) => {
        return jsonResponse(await getAutomationRule(ctx, params.ruleId));
    }),
);

export const PATCH = withApiErrorHandling(
    requirePermission<Params>('automations.manage', async (req: NextRequest, { params }, ctx) => {
        const expected = expectedVersionFrom(req);
        const input = await parseJsonBody(req, UpdateAutomationRuleSchema);
        return jsonResponse(await updateAutomationRule(ctx, params.ruleId, input, expected));
    }),
);

export const DELETE = withApiErrorHandling(
    requirePermission<Params>('automations.manage', async (req: NextRequest, { params }, ctx) => {
        return jsonResponse(await archiveAutomationRule(ctx, params.ruleId, expectedVersionFrom(req)));
    }),
);
