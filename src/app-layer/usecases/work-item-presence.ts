/**
 * An item's presence room (sub-phase 4.3c; docs/collaboration.md,
 * "Presence"; docs/porting/maps/4.3.md, "Presence"; ADR 0005 §5 R1; owner
 * decisions 433 to 436).
 *
 *   - `mintPresenceToken`: the presence-token route's usecase. A person who
 *     may read the item gets a 60-second token naming their sign-in session
 *     and its version, the workspace and the item; its access is always
 *     `read`, since a presence room carries no content. An item the caller
 *     cannot read is a 404.
 *   - `authorizeItemPresence`: the item branch of the collaboration
 *     server's authorisation (beside `authorizeCollaboration`, a page's), asked
 *     on every authentication, every token refresh and every notice that
 *     names the room or its person. It re-reads the session (live, its
 *     version current), the membership (ACTIVE in a live workspace, holding
 *     `work_items.view`) and the item (live, in a project the person may see,
 *     `loadReadableItem`, one statement), and the person's name from the
 *     membership, which the server writes into their presence state (ADR 0005
 *     §5: nobody appears as someone else).
 *
 * Presence is never stored, audited or logged with a person (decision 436):
 * nothing here writes.
 *
 * Written fresh for Islestone.
 */
import { resolveInitiatorContext } from '../context-system';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { visibleProjects } from '../policies/project-visibility';
import { assertCanReadWorkItems, mayReadWorkItems } from '../policies/work-item.policies';
import { assertActingAsPerson } from '../policies/person-only.policies';
import { loadReadableItem } from './work-item-shared';
import type { RequestContext } from '../types';
import { runInTenantReadContext } from '@/lib/db-context';
import { unauthorized } from '@/lib/errors/types';
import {
    COLLAB_TOKEN_REFRESH_MS,
    COLLAB_TOKEN_TTL_MS,
    issuePresenceToken,
    itemDocumentName,
    type PresenceTokenClaims,
} from '@/lib/collab/token';
import { sessionIsLive } from '@/lib/security/session-liveness';

export interface PresenceToken {
    token: string;
    documentName: string;
    expiresInMs: number;
    refreshInMs: number;
}

/**
 * Mint a presence token for an item the caller may read. `session` is the
 * sign-in session the request's JWT names; without one there is nothing to
 * bind, so the mint is refused (401). An API key, an agent or a job is
 * refused: only a person opens an item (ADR 0003 §4).
 */
export async function mintPresenceToken(
    ctx: RequestContext,
    workItemId: string,
    session: { userSessionId: string; sessionVersion: number } | null,
): Promise<PresenceToken> {
    assertCanReadWorkItems(ctx);
    assertActingAsPerson(ctx, 'Being shown in Here now');
    if (!session) throw unauthorized('Sign in again to be shown in Here now.');
    await runInTenantReadContext(ctx, async (db) => {
        await loadReadableItem(db, ctx, await visibleProjects(ctx, db), workItemId);
    });
    const token = issuePresenceToken({
        tenantId: ctx.tenantId,
        workItemId,
        userId: ctx.userId,
        userSessionId: session.userSessionId,
        sessionVersion: session.sessionVersion,
    });
    return {
        token,
        documentName: itemDocumentName(ctx.tenantId, workItemId),
        expiresInMs: COLLAB_TOKEN_TTL_MS,
        refreshInMs: COLLAB_TOKEN_REFRESH_MS,
    };
}

export type PresenceRefusal = 'SESSION' | 'MEMBERSHIP' | 'ITEM';
export type PresenceAuthorization =
    | { ok: true; displayName: string; projectId: string }
    | { ok: false; reason: PresenceRefusal };

/**
 * May the person the claims name still be present in this item's room?
 * Never throws for a refusal: the server closes the connection with a
 * generic reason.
 */
export async function authorizeItemPresence(claims: PresenceTokenClaims): Promise<PresenceAuthorization> {
    if (!(await sessionIsLive(claims))) return { ok: false, reason: 'SESSION' };
    const ctx = await resolveInitiatorContext({
        tenantId: claims.tenantId,
        userId: claims.userId,
        requestId: `presence-${claims.workItemId}`,
    });
    if (!ctx || !mayReadWorkItems(ctx)) return { ok: false, reason: 'MEMBERSHIP' };
    try {
        return await runInTenantReadContext(ctx, async (db): Promise<PresenceAuthorization> => {
            const item = await loadReadableItem(db, ctx, await visibleProjects(ctx, db), claims.workItemId);
            // The name presence shows is read here, from the person's id, never
            // taken from what a client puts in its state (ADR 0005 §5).
            const [party] = await MembershipRepository.partiesOf(db, ctx, [claims.userId]);
            return { ok: true as const, displayName: party?.name ?? '', projectId: item.projectId };
        });
    } catch {
        // A deleted or invisible item (or one in an invisible project) reads as absent.
        return { ok: false, reason: 'ITEM' };
    }
}
