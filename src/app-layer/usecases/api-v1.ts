/**
 * The two public-API reads that have no in-app twin (sub-phase 5.2a; owner
 * decision 642): the workspace with the calling key's own scopes and expiry,
 * and the members roster with each member's role.
 *
 * Every other v1 route calls the usecase a person's route calls (the map's
 * rule 4). The roster is the in-app roster's people (`users/assignable`) read
 * under `projects.view` (the `workspace:read` scope's key) rather than
 * `work_items.view`, because v1 files it with the workspace's configuration.
 *
 * Written fresh for Islestone.
 */
import { parseKey } from '../domain/work-item-key';
import { assertCanReadWorkConfig } from '../policies/work-config.policies';
import { MembershipRepository } from '../repositories/MembershipRepository';
import type { RequestContext } from '../types';
import { getWorkItemByKey } from './work-item';
import type { ApiKeyIdentity } from '@/lib/auth/api-key-auth';
import { knownScopes } from '@/lib/api-keys/scopes';
import { runInTenantContext } from '@/lib/db-context';
import { notFound } from '@/lib/errors/types';

/** Members a roster read answers, at most (a workspace's people, bounded far above any deployment). */
export const ROSTER_CAP = 5000;

export async function getApiWorkspace(ctx: RequestContext, key: ApiKeyIdentity) {
    return runInTenantContext(ctx, async (db) => {
        const tenant = await db.tenant.findFirst({ where: { id: ctx.tenantId, deletedAt: null }, select: { slug: true, name: true } });
        if (!tenant) throw notFound('Workspace not found');
        return {
            slug: tenant.slug,
            name: tenant.name,
            key: {
                id: key.id,
                scopes: knownScopes(key.scopes),
                expiresAt: key.expiresAt ? key.expiresAt.toISOString() : null,
                projectIds: key.projectIds ? [...key.projectIds] : null,
            },
        };
    });
}

export async function listApiMembers(ctx: RequestContext) {
    assertCanReadWorkConfig(ctx);
    return runInTenantContext(ctx, async (db) => {
        const rows = await MembershipRepository.activeRoster(db, ctx, ROSTER_CAP);
        return rows.map((m) => ({ id: m.user.id, name: m.user.name, email: m.user.email, role: m.role }));
    });
}

/**
 * A work item named by its id or its key (`ISL-12`, an old key included): the
 * id the person's usecases take. A key that is not found, or not visible, is
 * the same 404 a person gets.
 */
export async function resolveApiWorkItemId(ctx: RequestContext, idOrKey: string): Promise<string> {
    if (!parseKey(idOrKey)) return idOrKey;
    const { item } = await getWorkItemByKey(ctx, idOrKey);
    return item.id;
}
