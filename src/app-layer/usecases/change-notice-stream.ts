/**
 * The change-notice stream's rules (sub-phase 4.3a; ADR 0005 §4; owner
 * decisions 424, 425 and 437): who may open one, what it holds, and the
 * batched 60-second re-check of the people and sessions behind every open
 * stream of a workspace.
 *
 * The stream needs no permission key: it is the caller's own, like the bell
 * it replaced (the matrix's `SELF`), and each notice is checked against the
 * holder's keys and visibility when it is written (`noticeReaches`). It takes
 * a signed-in person only: an API key or an agent is refused (ADR 0003 §4),
 * and so is a request whose session names no sign-in session, which the
 * re-check could not hold to a revocation.
 *
 * Written fresh for Islestone.
 */
import { runInTenantReadContext } from '@/lib/db-context';
import { forbidden, UnauthorizedError } from '@/lib/errors/types';
import type { NoticeViewer } from '@/lib/live/notice-filter';
import { permissionsForMembership, type PermissionSet } from '@/lib/permissions';

import { buildTenantSystemJobContext } from '../context-system';
import { NOT_A_PERSON } from '../policies/person-only.policies';
import { resolveProjectVisibility } from '../policies/project-visibility';
import { MembershipRepository } from '../repositories/MembershipRepository';
import type { RequestContext } from '../types';

export interface StreamSession {
    userSessionId: string;
    sessionVersion: number;
}

/** What an open stream holds of its person: no database connection, a few hundred bytes. */
export interface StreamHolder {
    viewer: NoticeViewer;
    session: StreamSession;
}

/**
 * May this caller open a stream, and with what? Throws 403 for a caller that
 * is not a signed-in person, 401 for one whose session names no sign-in
 * session. Costs no statement: the request's context already holds the
 * permission set, and visibility is by role until 8.4.
 */
export function openChangeNoticeStream(ctx: RequestContext, session: StreamSession | null): StreamHolder {
    if (ctx.apiKeyId) {
        throw forbidden('The change-notice stream is opened by a signed-in person, not by an API key or an agent.', { reason: NOT_A_PERSON });
    }
    if (!session) throw new UnauthorizedError('A change-notice stream needs a sign-in session.');
    return {
        viewer: { userId: ctx.userId, permissions: ctx.appPermissions, visibility: resolveProjectVisibility(ctx) },
        session,
    };
}

export type RecheckVerdict = 'ok' | 'access' | 'changed';

/**
 * The 60-second re-check of one workspace's open streams, in ONE statement
 * (ADR 0005 §4): a stream whose session is revoked, expired, re-versioned or
 * not the person's, or whose person is no longer an ACTIVE member, ends with
 * `access`; one whose role or permission set changed ends with `changed`, so
 * its reconnect reloads them. A failed read decides nothing (every stream
 * `ok`): the next minute tries again, and an `access` notice is the fast path.
 */
export async function recheckChangeNoticeStreams(
    tenantId: string,
    holders: ReadonlyArray<StreamHolder>,
    now: Date = new Date(),
): Promise<RecheckVerdict[]> {
    if (holders.length === 0) return [];
    const ctx = await buildTenantSystemJobContext({ tenantId, job: 'change-notice-recheck' });
    const people = holders.map((h) => ({ userId: h.viewer.userId, userSessionId: h.session.userSessionId }));
    const rows = await runInTenantReadContext(ctx, (db) => MembershipRepository.streamRecheck(db, ctx, people));
    const byKey = new Map(rows.map((r) => [`${r.userId}\u0000${r.userSessionId}`, r]));
    return holders.map((h): RecheckVerdict => {
        const r = byKey.get(`${h.viewer.userId}\u0000${h.session.userSessionId}`);
        if (!r) return 'access';
        if (r.sessionVersion === null || r.sessionVersion !== h.session.sessionVersion) return 'access';
        if (r.sessionUserId !== h.viewer.userId || r.revokedAt || !r.expiresAt || r.expiresAt.getTime() <= now.getTime()) return 'access';
        if (r.status !== 'ACTIVE' || !r.role) return 'access';
        const permissions = permissionsForMembership({
            role: r.role,
            customRole: r.customRoleBase ? { baseRole: r.customRoleBase, grantsJson: r.customRoleGrants } : null,
        });
        return samePermissions(permissions, h.viewer.permissions) ? 'ok' : 'changed';
    });
}

function samePermissions(a: PermissionSet, b: PermissionSet): boolean {
    return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

function sorted(value: unknown): unknown {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map((k) => [k, sorted((value as Record<string, unknown>)[k])]));
}
