/**
 * A page's export (sub-phase 4.1e; docs/pages.md, "Export and print"; owner
 * decision 365): `?format=md`, the page's stored content as a Markdown file,
 * audited `PAGE_EXPORTED` (`pages.view`). No other format: the print view is
 * the browser's PDF (`/t/<slug>/pages/<id>/print`).
 */
import type { NextRequest } from 'next/server';

import { withApiErrorHandling } from '@/lib/errors/api';
import { badRequest } from '@/lib/errors/types';
import { requirePermission } from '@/lib/security/permission-middleware';
import { exportPageMarkdown } from '@/app-layer/usecases/page-version';

export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; pageId: string }>('pages.view', async (req: NextRequest, { params }, ctx) => {
        if (req.nextUrl.searchParams.get('format') !== 'md') throw badRequest('Export a page as Markdown: format=md.', { reason: 'EXPORT_FORMAT' });
        const file = await exportPageMarkdown(ctx, params.pageId);
        return new Response(file.body, {
            status: 200,
            headers: {
                'Content-Type': 'text/markdown; charset=utf-8',
                'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            },
        });
    }),
);
