import { unstable_noStore as noStore } from 'next/cache';
import type { ReactNode } from 'react';

import { printTenantValue } from '@/lib/server/print-context.server';

export const dynamic = 'force-dynamic';

/**
 * The print views' layout (sub-phase 4.1e; docs/pages.md, "Export and
 * print"; owner decision 365): the same security boundary as the workspace
 * app layout (`(app)/layout.tsx`: the session, then `getTenantServerContext`
 * with its membership and workspace MFA gate, a slug the person is not in a
 * 404; `printTenantValue`), and no application shell, so the browser prints
 * the page alone. Each page under it reads through the usecases as the
 * caller, so this layout is the boundary, not the authority.
 *
 * Written fresh for Islestone.
 */
export default async function WorkspacePrintLayout({ children, params }: { children: ReactNode; params: Promise<{ tenantSlug: string }> }) {
    noStore();
    const { tenantSlug } = await params;
    await printTenantValue(tenantSlug);
    return children;
}
