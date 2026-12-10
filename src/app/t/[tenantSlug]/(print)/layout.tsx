import { unstable_noStore as noStore } from 'next/cache';
import { notFound, redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { auth } from '@/auth';
import { isAppError } from '@/lib/errors/types';
import { getTenantServerContext } from '@/lib/server/tenant-context.server';

export const dynamic = 'force-dynamic';

/**
 * The print views' layout (sub-phase 4.1e; docs/pages.md, "Export and
 * print"; owner decision 365): the same security boundary as the workspace
 * app layout (`(app)/layout.tsx`: the session, then `getTenantServerContext`
 * with its membership and workspace MFA gate, a slug the person is not in a
 * 404), and no application shell, so the browser prints the page alone. Each
 * page under it reads through the usecases as the caller, so this layout is
 * the boundary, not the authority.
 *
 * Written fresh for Islestone.
 */
export default async function WorkspacePrintLayout({ children, params }: { children: ReactNode; params: Promise<{ tenantSlug: string }> }) {
    noStore();
    const { tenantSlug } = await params;
    const session = await auth();
    if (!session?.user?.id) redirect(`/login?next=${encodeURIComponent(`/t/${tenantSlug}`)}`);
    const { user } = session;
    try {
        await getTenantServerContext({
            tenantSlug,
            userId: user.id,
            session: {
                membershipTenantIds: (user.memberships ?? []).map((m) => m.tenantId),
                mfaPendingTenantIds: user.mfaPendingTenantIds ?? [],
            },
        });
    } catch (err) {
        if (isAppError(err) && (err.status === 404 || err.status === 403)) notFound();
        throw err;
    }
    return children;
}
