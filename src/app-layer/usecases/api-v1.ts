/**
 * The two public-API reads that have no in-app twin (sub-phase 5.2a; owner
 * decision 642): the workspace with the calling key's own scopes and expiry,
 * and the members roster with each member's role.
 *
 * Every other v1 route calls the usecase a person's route calls (the map's
 * rule 4). Since 5.2b two writes need a word of their own here: a change
 * that names a status is the state change's write (`setWorkItemState`), the
 * rest the edit's (`updateWorkItem`), never both in one request; and a
 * comment's change answers the comment as it now reads. The roster is the in-app roster's people (`users/assignable`) read
 * under `projects.view` (the `workspace:read` scope's key) rather than
 * `work_items.view`, because v1 files it with the workspace's configuration.
 *
 * Written fresh for Islestone.
 */
import { parseKey } from '../domain/work-item-key';
import { assertCanReadWorkConfig } from '../policies/work-config.policies';
import { assertCanReadWorkItems } from '../policies/work-item.policies';
import { visibleProjects } from '../policies/project-visibility';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { MentionRepository } from '../repositories/MentionRepository';
import { CommentRepository } from '../repositories/WorkItemRepository';
import type { RequestContext } from '../types';
import { itemTextFromStored, type ItemTextInput } from './item-text';
import { getWorkItemByKey, setWorkItemState, updateWorkItem, type UpdateWorkItemInput } from './work-item';
import { loadVisibleItem } from './work-item-shared';
import type { ApiKeyIdentity } from '@/lib/auth/api-key-auth';
import { knownScopes } from '@/lib/api-keys/scopes';
import { runInTenantContext } from '@/lib/db-context';
import { badRequest, notFound } from '@/lib/errors/types';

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

/** 400 `STATUS_CHANGED_ALONE`: a change names a status and other fields; send them as two requests. */
export const STATUS_CHANGED_ALONE = 'STATUS_CHANGED_ALONE' as const;

/**
 * `PATCH /api/v1/work-items/{id}` (5.2b, decision 642): the edit's fields
 * through `updateWorkItem` (428 for a title or description without
 * `If-Match`, 409 on a stale version, the field set), or a status through
 * `setWorkItemState` (its review check, its closing effects), each the write a
 * person's route makes. A request naming both is refused: they are two writes
 * with two versions, and a status refused after the fields were written would
 * leave half a change.
 */
export async function updateApiWorkItem(
    ctx: RequestContext,
    id: string,
    change: { fields: UpdateWorkItemInput & { description?: ItemTextInput }; stateId: string | undefined },
    expectedVersion: number | undefined,
) {
    const named = Object.keys(change.fields).filter((k) => (change.fields as Record<string, unknown>)[k] !== undefined);
    if (change.stateId !== undefined) {
        if (named.length > 0) {
            throw badRequest('A status change is a write of its own: send statusId alone, then the other fields.', { reason: STATUS_CHANGED_ALONE, fields: named });
        }
        return setWorkItemState(ctx, id, { stateId: change.stateId }, expectedVersion);
    }
    if (named.length === 0) throw badRequest('Name at least one field to change.', { reason: 'NOTHING_TO_CHANGE' });
    return updateWorkItem(ctx, id, change.fields, expectedVersion);
}

/** One comment of a visible item as it reads now (the answer to a v1 comment change). */
export async function getApiComment(ctx: RequestContext, workItemId: string, commentId: string) {
    assertCanReadWorkItems(ctx);
    return runInTenantContext(ctx, async (db) => {
        await loadVisibleItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        const c = await CommentRepository.getWithBody(db, ctx, workItemId, commentId);
        if (!c) throw notFound('Comment not found');
        const mentioned = await MentionRepository.listForSource(db, ctx, { workItemId, commentId });
        return { ...c, body: itemTextFromStored(c.body, c.bodyJson, mentioned) };
    });
}
