/**
 * Settings → Files (sub-phase 4.4a; owner decision 453).
 *
 *   - GET (`admin.view`): the workspace's limits, switch and intake email's
 *     attachments, with the deployment's ceilings and the limits in force.
 *   - PUT (`admin.manage`): `{ maxFileBytes, maxWorkspaceBytes,
 *     attachmentsOn, intakeEmailAttachments }`, each limit `null` for the
 *     ceiling; `If-Match` the version read (409 `VERSION_CONFLICT`); audited
 *     `FILE_SETTINGS_CHANGED`.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { getFileSettings, setFileSettings } from '@/app-layer/usecases/file-settings';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { expectedVersionFrom } from '@/lib/http/if-match';
import { FileSettingsSchema } from '@/lib/schemas/files';
import { requirePermission } from '@/lib/security/permission-middleware';
import { parseJsonBody } from '@/lib/validation/route';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('admin.view', async (_req: NextRequest, _args, ctx) => jsonResponse(await getFileSettings(ctx))),
);

export const PUT = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('admin.manage', async (req: NextRequest, _args, ctx) => {
        const input = await parseJsonBody(req, FileSettingsSchema);
        return jsonResponse(await setFileSettings(ctx, input, expectedVersionFrom(req)));
    }),
);
