import { notFound, redirect } from 'next/navigation';

import { auth } from '@/auth';
import { isAppError } from '@/lib/errors/types';
import { getTenantServerContext } from '@/lib/server/tenant-context.server';
import type { TenantContextValue } from '@/lib/tenant-context-provider';

/**
 * The print views' gate (sub-phase 4.1e; docs/pages.md, "Export and print"):
 * the same security boundary as the workspace app layout (the session, then
 * `getTenantServerContext` with its membership and workspace MFA gate, a slug
 * the person is not in a 404), answering the workspace's values as the app
 * layout hands them to `TenantProvider`. The print layout calls it as its
 * boundary; an electrical design's print view (4.6d) calls it again for the
 * values its drawing's chunk mounts, so the print route's first load carries
 * no provider.
 *
 * Written fresh for Islestone.
 */
export async function printTenantValue(tenantSlug: string): Promise<TenantContextValue> {
    const session = await auth();
    if (!session?.user?.id) redirect(`/login?next=${encodeURIComponent(`/t/${tenantSlug}`)}`);
    const { user } = session;
    try {
        const ctx = await getTenantServerContext({
            tenantSlug,
            userId: user.id,
            session: {
                membershipTenantIds: (user.memberships ?? []).map((m) => m.tenantId),
                mfaPendingTenantIds: user.mfaPendingTenantIds ?? [],
            },
        });
        return {
            userId: user.id,
            tenantId: ctx.tenant.id,
            tenantSlug: ctx.tenant.slug,
            tenantName: ctx.tenant.name,
            role: ctx.role,
            membershipRole: ctx.membershipRole,
            permissions: ctx.permissions,
            appPermissions: ctx.appPermissions,
        };
    } catch (err) {
        if (isAppError(err) && (err.status === 404 || err.status === 403)) notFound();
        throw err;
    }
}
