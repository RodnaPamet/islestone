/**
 * Is a sign-in session still live? (sub-phase 4.1b; ADR 0005 §6.2.)
 *
 * The collaboration server holds a person's connection open for as long as
 * their editor is open, so it cannot rely on the session cookie: every
 * authentication and every token refresh (`authorizeCollaboration`) asks this
 * against the token's claims. A session is live when:
 *
 *   - its `UserSession` row exists, belongs to the person, is not revoked
 *     and has not expired (a revocation, "sign out other sessions" and
 *     "revoke all" stamp `revokedAt`, `session-security.ts`);
 *   - the person's `sessionVersion` still equals the one the session was
 *     minted with (a revocation by version bumps it, as the jwt callback
 *     reads it in `src/auth.ts`).
 *
 * Read-only: unlike `verifyAndTouchSession` it never stamps a row, so a page
 * kept open does not keep a session "active". Kept apart from
 * `session-tracker.ts`, which loads `next-auth/jwt` (never reachable from the
 * collaboration server's bundle: `tests/guards/worker-import-graph.test.ts`).
 *
 * Server-only. Written fresh for Islestone.
 */
import { prisma } from '@/lib/prisma';

export interface SessionClaims {
    userId: string;
    userSessionId: string;
    sessionVersion: number;
}

export async function sessionIsLive(claims: SessionClaims, now: Date = new Date()): Promise<boolean> {
    const [user, session] = await Promise.all([
        prisma.user.findUnique({ where: { id: claims.userId }, select: { sessionVersion: true } }),
        prisma.userSession.findUnique({
            where: { sessionId: claims.userSessionId },
            select: { userId: true, revokedAt: true, expiresAt: true },
        }),
    ]);
    if (!user || user.sessionVersion !== claims.sessionVersion) return false;
    if (!session || session.userId !== claims.userId || session.revokedAt) return false;
    return session.expiresAt.getTime() > now.getTime();
}
