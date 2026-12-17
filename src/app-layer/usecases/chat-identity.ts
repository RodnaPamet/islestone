/**
 * A member's linked chat accounts (sub-phase 5.4a; ADR 0022; docs/chat.md,
 * "Linking your Slack account"; the map's "Linking a chat account" and rules
 * 6 and 29; owner decisions 704 and 705).
 *
 *   - Started in Islestone, on the member's own page (`/t/<slug>/account/chat`,
 *     `work_items.view`, a signed-in person past the workspace's MFA gate):
 *     "Link" signs the person in with Slack (OpenID Connect, `openid profile`,
 *     a nonce and a sealed single-use state). Nothing in Slack links an
 *     account by itself: a chat surface only sends the person to the page.
 *   - Proved by Slack: the ID token is verified by the copied `verifyIdToken`
 *     (`signInWithSlack`), and its Slack team must be a connection of this
 *     workspace. Only the Slack user id is kept: no token, address, name or
 *     profile.
 *   - One link per member per connection, one member per Slack user: a second
 *     member linking the same Slack user is refused 409 `CHAT_ACCOUNT_IN_USE`,
 *     naming nothing; a member already linked to another Slack user of the
 *     same Slack workspace unlinks first (`CHAT_ALREADY_LINKED`).
 *   - Ended (decision 705) by the person, by an admin under
 *     `integrations.manage` (audited `AUTHZ_DENIED` for anyone else), with the
 *     membership (the key cascades), by "Sign out of all sessions" and by an
 *     admin's "Revoke all sessions" (`endChatLinksOfPerson`,
 *     `endChatLinksInWorkspace`), and with the connection.
 *
 * Audited `CHAT_ACCOUNT_LINKED` / `CHAT_ACCOUNT_UNLINKED` with ids, never a
 * Slack id or name. Written fresh for Islestone.
 */
import { Prisma } from '@prisma/client';

import { logEvent } from '../events/audit';
import { SlackRefusedError, signInWithSlack, slackOpenIdUrl } from '../integrations/providers/chat/slack';
import { IntegrationAuthError } from '../integrations/http-errors';
import { assertMayLinkChatAccount, mayLinkChatAccount, mayReadChatSettings } from '../policies/chat.policies';
import { ChatRepository } from '../repositories/ChatRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import type { RequestContext } from '../types';
import { buildTenantSystemJobContext } from '../context-system';
import { SLACK_IDENTITY_CALLBACK_PATH, chatCallbackUrl } from './chat-connection';
import { appendAuditEntryOrQueue } from '@/lib/audit';
import { IdTokenRefusedError } from '@/lib/chat/id-token';
import { CHAT_LINK_STATE_COOKIE, newChatNonces, sealChatState } from '@/lib/chat/oauth-state';
import { isSlackAvailable } from '@/lib/chat/switch';
import type { MyChatAccountsView } from '@/lib/chat/types';
import { runInTenantContext, runInTenantReadContext } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { ConflictError, NotFoundError, badRequest, forbidden } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';

/** The member's own page: each Slack workspace this workspace connected, and their link to it. */
export async function getMyChatAccounts(ctx: RequestContext): Promise<MyChatAccountsView> {
    assertMayLinkChatAccount(ctx);
    return runInTenantReadContext(ctx, async (db) => {
        const [connections, links] = await Promise.all([ChatRepository.connections(db, ctx), ChatRepository.identitiesOfUser(db, ctx, ctx.userId)]);
        const byConnection = new Map(links.map((l) => [l.connectionId, l]));
        return {
            slackAvailable: isSlackAvailable(),
            mayLink: mayLinkChatAccount(ctx),
            accounts: connections
                .filter((c) => c.state !== 'DISCONNECTING')
                .map((c) => {
                    const link = byConnection.get(c.id);
                    return {
                        connectionId: c.id,
                        provider: c.provider,
                        name: c.nameEncrypted,
                        state: c.state,
                        identity: link ? { id: link.id, linkedAt: link.linkedAt.toISOString(), lastActedAt: link.lastActedAt?.toISOString() ?? null } : null,
                    };
                }),
        };
    });
}

/**
 * "Link": Sign in with Slack's authorize URL, the connection's Slack team
 * named so Slack opens it, and the sealed state carrying the OpenID nonce.
 */
export async function startSlackLink(ctx: RequestContext, connectionId: string): Promise<{ authorizeUrl: string; stateCookie: { name: string; value: string } }> {
    assertMayLinkChatAccount(ctx);
    if (!isSlackAvailable()) throw new ConflictError('Slack is not available on this deployment.', { reason: 'SLACK_UNAVAILABLE' });
    const connection = await runInTenantReadContext(ctx, (db) => ChatRepository.connection(db, ctx, connectionId));
    if (!connection) throw new NotFoundError('Chat connection not found.');
    if (connection.state !== 'CONNECTED') throw new ConflictError('This Slack workspace is not connected.', { reason: 'CHAT_NOT_CONNECTED' });
    const redirectUri = chatCallbackUrl(SLACK_IDENTITY_CALLBACK_PATH);
    if (!redirectUri) throw new ConflictError('This deployment has no public address to return to.', { reason: 'NO_PUBLIC_ORIGIN' });
    if (!ctx.tenantSlug) throw new ConflictError('The workspace could not be named.', { reason: 'NO_WORKSPACE_SLUG' });
    const { nonce, oidcNonce } = newChatNonces();
    const value = sealChatState({ purpose: 'link', nonce, oidcNonce, tenantSlug: ctx.tenantSlug, userId: ctx.userId });
    return {
        authorizeUrl: slackOpenIdUrl({ state: nonce, nonce: oidcNonce, redirectUri, teamId: connection.providerWorkspaceId }),
        stateCookie: { name: CHAT_LINK_STATE_COOKIE, value },
    };
}

export type ChatLinkOutcome = 'linked' | 'refused' | 'in_use' | 'already_linked' | 'not_connected';

/** The identity callback's work, after the route checked the state, its single use and its person. */
export async function completeSlackLink(ctx: RequestContext, input: { code: string; oidcNonce: string }): Promise<ChatLinkOutcome> {
    assertMayLinkChatAccount(ctx);
    if (!isSlackAvailable()) throw new ConflictError('Slack is not available on this deployment.', { reason: 'SLACK_UNAVAILABLE' });
    const redirectUri = chatCallbackUrl(SLACK_IDENTITY_CALLBACK_PATH);
    if (!redirectUri) throw new ConflictError('This deployment has no public address to return to.', { reason: 'NO_PUBLIC_ORIGIN' });

    let signedIn;
    try {
        signedIn = await signInWithSlack({ code: input.code, redirectUri, nonce: input.oidcNonce });
    } catch (err) {
        if (err instanceof IdTokenRefusedError || err instanceof SlackRefusedError || err instanceof IntegrationAuthError) {
            logger.warn('slack sign-in refused', { component: 'chat', tenantId: ctx.tenantId, code: err instanceof IdTokenRefusedError ? err.reason : err instanceof SlackRefusedError ? err.code : 'credential' });
            return 'refused';
        }
        throw err;
    }

    try {
        return await runInTenantContext(ctx, async (db) => {
            const connection = (await ChatRepository.connections(db, ctx)).find(
                (c) => c.provider === 'SLACK' && c.providerWorkspaceId === signedIn.teamId && c.state === 'CONNECTED',
            );
            if (!connection) return 'not_connected' as const;
            // A row that names a member: the person read FOR KEY SHARE first.
            const active = await MembershipRepository.lockActiveUserIds(db, ctx, [ctx.userId]);
            if (!active.has(ctx.userId)) throw forbidden('Only an active member links a chat account.');
            const theirs = await ChatRepository.identityOfProviderUser(db, ctx, connection.id, signedIn.userId);
            if (theirs) return theirs.userId === ctx.userId ? ('linked' as const) : ('in_use' as const);
            const mine = (await ChatRepository.identitiesOfUser(db, ctx, ctx.userId)).find((l) => l.connectionId === connection.id);
            if (mine) return 'already_linked' as const;
            const row = await ChatRepository.createIdentity(db, ctx, { connectionId: connection.id, userId: ctx.userId, providerUserId: signedIn.userId });
            await logEvent(db, ctx, {
                action: 'CHAT_ACCOUNT_LINKED',
                entityType: 'ChatIdentity',
                entityId: row.id,
                details: 'Linked a Slack account',
                detailsJson: { category: 'entity_lifecycle', entityName: 'ChatIdentity', operation: 'created' },
                metadata: { provider: 'SLACK', connectionId: connection.id },
            });
            return 'linked' as const;
        });
    } catch (err) {
        // Two members racing for one Slack user, or the same member twice: the unique keys decide.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return 'in_use';
        throw err;
    }
}

/**
 * "Unlink" (through the undo toast): the member's own link, or another
 * member's under `integrations.manage` (refused with an audited 403 for
 * anyone else).
 */
export async function unlinkChatIdentity(ctx: RequestContext, identityId: string): Promise<{ removed: true }> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(identityId)) throw badRequest('The linked account id is not valid.');
    const row = await runInTenantReadContext(ctx, (db) => ChatRepository.identity(db, ctx, identityId));
    if (!row) throw new NotFoundError('Linked chat account not found.');
    const own = row.userId === ctx.userId;
    if (!own && !mayReadChatSettings(ctx)) {
        await appendAuditEntryOrQueue({
            tenantId: ctx.tenantId,
            userId: ctx.userId,
            actorType: ctx.apiKeyId ? 'API_KEY' : 'USER',
            entity: 'ChatIdentity',
            entityId: identityId,
            action: 'AUTHZ_DENIED',
            details: "Removing another member's linked chat account refused",
            detailsJson: { category: 'access', event: 'authz_denied', reason: 'CHAT_IDENTITY_NOT_OWN', role: ctx.role },
            requestId: ctx.requestId,
            metadataJson: { role: ctx.role, verb: 'unlink_chat_account' },
        });
        throw forbidden("Removing another member's linked chat account needs the permission to manage integrations.", { reason: 'CHAT_IDENTITY_NOT_OWN' });
    }
    if (own) assertMayLinkChatAccount(ctx);
    await runInTenantContext(ctx, async (db) => {
        if ((await ChatRepository.deleteIdentity(db, ctx, identityId)) === 0) throw new NotFoundError('Linked chat account not found.');
        await logEvent(db, ctx, {
            action: 'CHAT_ACCOUNT_UNLINKED',
            entityType: 'ChatIdentity',
            entityId: identityId,
            details: own ? 'Unlinked their Slack account' : "Removed a member's linked Slack account",
            detailsJson: { category: 'entity_lifecycle', entityName: 'ChatIdentity', operation: 'deleted' },
            metadata: { provider: 'SLACK', connectionId: row.connectionId, own, ...(own ? {} : { memberUserId: row.userId }) },
        });
    });
    return { removed: true };
}

/**
 * "Sign out of all sessions" (decision 705): every link of the person, in
 * every workspace they belong to (a session is the person's, not a
 * workspace's). Called after the sessions' commit; each workspace's links are
 * removed and audited as that workspace's system user. Never throws: a
 * failure is logged and the sessions stay revoked.
 */
export async function endChatLinksOfPerson(userId: string, why: 'sessions_revoked'): Promise<number> {
    try {
        const tenants = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) => ChatRepository.workspacesLinkedBy(db, userId));
        let removed = 0;
        for (const tenantId of tenants) {
            // guardrail-allow: n+1 — one transaction per workspace the person linked in, at most 200.
            const ctx = await buildTenantSystemJobContext({ tenantId, job: 'chat-links-end', discriminator: userId });
            removed += await runInTenantContext(ctx, async (db) => {
                const ids = await ChatRepository.deleteIdentitiesOfUser(db, ctx, userId);
                for (const id of ids) {
                    // guardrail-allow: n+1 — one audit entry per link, at most ten a workspace.
                    await logEvent(db, ctx, {
                        action: 'CHAT_ACCOUNT_UNLINKED',
                        entityType: 'ChatIdentity',
                        entityId: id,
                        details: 'A linked Slack account ended with its sessions',
                        detailsJson: { category: 'entity_lifecycle', entityName: 'ChatIdentity', operation: 'deleted' },
                        metadata: { provider: 'SLACK', memberUserId: userId, why },
                    });
                }
                return ids.length;
            });
        }
        return removed;
    } catch (err) {
        logger.warn('chat links could not be ended with the sessions', { component: 'chat', error: err instanceof Error ? err.name : 'unknown' });
        return 0;
    }
}

/**
 * An admin's "Revoke all sessions" (decision 705, the incident lever): every
 * link of every ACTIVE member in this workspace. Never throws.
 */
export async function endChatLinksInWorkspace(ctx: RequestContext, memberIds: readonly string[]): Promise<number> {
    if (memberIds.length === 0) return 0;
    try {
        return await runInTenantContext(ctx, async (db) => {
            const ended = await ChatRepository.deleteIdentitiesOfUsers(db, ctx, memberIds);
            if (ended === 0) return 0;
            await logEvent(db, ctx, {
                action: 'CHAT_ACCOUNTS_UNLINKED',
                entityType: 'Tenant',
                entityId: ctx.tenantId,
                details: `Ended ${ended} linked Slack accounts with the workspace's sessions`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'ChatIdentity', operation: 'deleted' },
                metadata: { provider: 'SLACK', count: ended, why: 'all_sessions_revoked' },
            });
            return ended;
        });
    } catch (err) {
        logger.warn('chat links could not be ended with the workspace sessions', { component: 'chat', tenantId: ctx.tenantId, error: err instanceof Error ? err.name : 'unknown' });
        return 0;
    }
}
