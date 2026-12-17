/**
 * A workspace's Slack connection (sub-phase 5.4a; ADR 0022; docs/chat.md,
 * "Connecting"; the map's "Connecting", "Privacy, audit and encryption" and
 * rules 2 to 4 and 25; owner decisions 700, 701 and 703).
 *
 *   - Settings → Chat reads the connections under `integrations.manage`.
 *   - "Connect Slack" and "Disconnect" are a signed-in person's acts under
 *     the same key (`assertMayManageChat`): never an API key, an automation,
 *     an agent or a job (rule 2). At most five connections a provider.
 *   - The install's callback exchanges Slack's code for the workspace's bot
 *     token (a workspace-level install, no token rotation; an Enterprise Grid
 *     org-wide install refused), stores it encrypted under the workspace's key
 *     with the granted scopes, and refuses a Slack team another workspace
 *     connected (409 `CHAT_WORKSPACE_IN_USE`, naming nothing; rule 3).
 *   - A disconnect moves the connection to DISCONNECTING and queues the
 *     teardown: Slack's `apps.uninstall` first (it revokes the token), then
 *     the token, the links and the row (rule 25). A refused credential
 *     finishes locally.
 *   - Slack's own `app_uninstalled` and `tokens_revoked`, or a call refused for
 *     its credential, stop it (`REMOVED_AT_PROVIDER`, the token destroyed in
 *     the same write) with one `CHAT_CONNECTION_STOPPED` bell.
 *
 * Every write is audited with ids and the provider, never a name or a token.
 * Written fresh for Islestone; the OAuth round trip follows calendar sync's
 * construction (`calendar-connection.ts`).
 */
import type { ChatConnectionStopReason } from '@prisma/client';
import { Prisma } from '@prisma/client';

import { logEvent } from '../events/audit';
import { IntegrationAuthError } from '../integrations/http-errors';
import { SlackRefusedError, exchangeSlackInstallCode, slackInstallUrl, uninstallSlackApp } from '../integrations/providers/chat/slack';
import { isValidBullMqJobId } from '../jobs/fan-out';
import { enqueue } from '../jobs/queue';
import { appLink } from '../notifications/app-link';
import { createChatConnectionStoppedNotifications } from '../notifications/chat';
import { assertMayManageChat, assertMayReadChatSettings, mayManageChat } from '../policies/chat.policies';
import { CHAT_CONNECTIONS_PER_PROVIDER, CHAT_IDENTITY_PAGE, ChatRepository } from '../repositories/ChatRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import type { RequestContext } from '../types';
import { buildTenantSystemJobContext } from '../context-system';
import { env } from '@/env';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { CHAT_CONNECT_STATE_COOKIE, newChatNonces, sealChatState } from '@/lib/chat/oauth-state';
import { isSlackAvailable } from '@/lib/chat/switch';
import type { ChatConnectionData, ChatIdentityPage, ChatSettingsView } from '@/lib/chat/types';
import { runInTenantContext, runInTenantReadContext } from '@/lib/db-context';
import { ConflictError, NotFoundError, badRequest } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';

/** Slack's install returns here (a signed-in path, not a machine caller). */
/**
 * A chat job's id: the job's name and one stable key (a connection's id, a
 * Slack event's id cut to letters, digits, `_` and `-`), so BullMQ keeps one
 * job per key. Colon-free by construction and checked, as
 * `tests/guards/bullmq-job-id-rule.test.ts` asks (#3554).
 */
export function chatJobId(job: 'chat-event' | 'chat-preview' | 'chat-teardown' | 'chat-channel-post', key: string): string {
    const id = `${job}-${key.replace(/[^A-Za-z0-9_-]/g, '')}`;
    if (!isValidBullMqJobId(id)) throw new Error(`chatJobId: "${id}" is not a valid BullMQ job id`);
    return id;
}

export const SLACK_INSTALL_CALLBACK_PATH = '/api/integrations/chat/slack/callback';
/** Sign in with Slack (a member linking their own account) returns here. */
export const SLACK_IDENTITY_CALLBACK_PATH = '/api/integrations/chat/slack/identity-callback';

/** An absolute callback URL on the deployment's public origin, or null when it has none. */
export function chatCallbackUrl(path: string): string | null {
    const url = appLink(path);
    return /^https?:\/\//.test(url) ? url : null;
}

function assertSlackAvailable(): void {
    if (!isSlackAvailable()) throw new ConflictError('Slack is not available on this deployment.', { reason: 'SLACK_UNAVAILABLE' });
}

const CURSOR = /^([0-9]{13})\.([A-Za-z0-9_-]{1,64})$/;

function encodeCursor(row: { linkedAt: Date; id: string }): string {
    return `${row.linkedAt.getTime()}.${row.id}`;
}

function decodeCursor(cursor: string | null | undefined): { linkedAt: Date; id: string } | null {
    if (!cursor) return null;
    const m = CURSOR.exec(cursor);
    if (!m) throw badRequest('The cursor is not valid.', { reason: 'CURSOR_INVALID' });
    return { linkedAt: new Date(Number(m[1])), id: m[2]! };
}

// ─── Reads ───────────────────────────────────────────────────────────

/** Settings → Chat: the workspace's connections with their linked-account counts. */
export async function getChatSettings(ctx: RequestContext): Promise<ChatSettingsView> {
    assertMayReadChatSettings(ctx);
    return runInTenantReadContext(ctx, async (db) => {
        const rows = await ChatRepository.connections(db, ctx);
        const counts = await ChatRepository.identityCounts(db, ctx, rows.map((r) => r.id));
        const connections: ChatConnectionData[] = rows.map((r) => ({
            id: r.id,
            provider: r.provider,
            name: r.nameEncrypted,
            state: r.state,
            stopReason: r.stopReason,
            connectedAt: r.createdAt.toISOString(),
            lastReceivedAt: r.lastReceivedAt?.toISOString() ?? null,
            linkedAccounts: counts.get(r.id) ?? 0,
            version: r.version,
        }));
        return { slackAvailable: isSlackAvailable(), connections, connectionLimit: CHAT_CONNECTIONS_PER_PROVIDER };
    });
}

export async function getChatConnection(ctx: RequestContext, connectionId: string): Promise<ChatConnectionData> {
    const view = await getChatSettings(ctx);
    const found = view.connections.find((c) => c.id === connectionId);
    if (!found) throw new NotFoundError('Chat connection not found.');
    return found;
}

/** A connection's linked accounts, keyset-paged; each named by the member's name in Islestone, never Slack's profile. */
export async function listChatConnectionIdentities(ctx: RequestContext, connectionId: string, cursor?: string | null): Promise<ChatIdentityPage> {
    assertMayReadChatSettings(ctx);
    const after = decodeCursor(cursor);
    return runInTenantReadContext(ctx, async (db) => {
        const connection = await ChatRepository.connection(db, ctx, connectionId);
        if (!connection) throw new NotFoundError('Chat connection not found.');
        const rows = await ChatRepository.identitiesOfConnection(db, ctx, connectionId, after);
        const page = rows.slice(0, CHAT_IDENTITY_PAGE);
        const names = new Map((await MembershipRepository.partiesOf(db, ctx, page.map((r) => r.userId))).map((p) => [p.userId, p.name]));
        return {
            identities: page.map((r) => ({
                id: r.id,
                userId: r.userId,
                name: names.get(r.userId) ?? null,
                linkedAt: r.linkedAt.toISOString(),
                lastActedAt: r.lastActedAt?.toISOString() ?? null,
            })),
            nextCursor: rows.length > CHAT_IDENTITY_PAGE ? encodeCursor(page[page.length - 1]!) : null,
        };
    });
}

// ─── Connect ─────────────────────────────────────────────────────────

/**
 * "Connect Slack": Slack's authorize URL (the bot scopes, no user scope) and
 * the sealed state, bound to the person and the workspace, single use, ten
 * minutes. The browser navigates to it: a top-level navigation, no CSP change.
 */
export async function startSlackConnect(ctx: RequestContext): Promise<{ authorizeUrl: string; stateCookie: { name: string; value: string } }> {
    assertMayManageChat(ctx);
    assertSlackAvailable();
    const count = await runInTenantReadContext(ctx, (db) => ChatRepository.countOfProvider(db, ctx, 'SLACK'));
    if (count >= CHAT_CONNECTIONS_PER_PROVIDER) {
        throw new ConflictError(`A workspace connects at most ${CHAT_CONNECTIONS_PER_PROVIDER} Slack workspaces.`, { reason: 'CHAT_CONNECTION_LIMIT' });
    }
    const redirectUri = chatCallbackUrl(SLACK_INSTALL_CALLBACK_PATH);
    if (!redirectUri) throw new ConflictError('This deployment has no public address to return to.', { reason: 'NO_PUBLIC_ORIGIN' });
    if (!ctx.tenantSlug) throw new ConflictError('The workspace could not be named.', { reason: 'NO_WORKSPACE_SLUG' });
    const { nonce } = newChatNonces();
    const value = sealChatState({ purpose: 'connect', nonce, tenantSlug: ctx.tenantSlug, userId: ctx.userId });
    return { authorizeUrl: slackInstallUrl({ state: nonce, redirectUri }), stateCookie: { name: CHAT_CONNECT_STATE_COOKIE, value } };
}

export type ChatConnectOutcome = 'connected' | 'refused' | 'in_use' | 'org_install' | 'limit' | 'disconnecting' | 'wrong_app';

/**
 * The install callback's work, after the route checked the sealed state, its
 * single use and that its user is the session's.
 */
export async function completeSlackConnect(ctx: RequestContext, input: { code: string }): Promise<ChatConnectOutcome> {
    assertMayManageChat(ctx);
    assertSlackAvailable();
    const redirectUri = chatCallbackUrl(SLACK_INSTALL_CALLBACK_PATH);
    if (!redirectUri) throw new ConflictError('This deployment has no public address to return to.', { reason: 'NO_PUBLIC_ORIGIN' });

    let install;
    try {
        install = await exchangeSlackInstallCode({ code: input.code, redirectUri });
    } catch (err) {
        if (err instanceof IntegrationAuthError || err instanceof SlackRefusedError) {
            logger.warn('slack install refused at the exchange', { component: 'chat', tenantId: ctx.tenantId, code: err instanceof SlackRefusedError ? err.code : 'credential' });
            return 'refused';
        }
        throw err;
    }
    // Decision 701: an Enterprise Grid org-wide install is refused in 5.4.
    if (install.organisationWide) {
        await uninstallSlackApp(install.botToken).catch(() => undefined);
        return 'org_install';
    }
    // The install must be of this deployment's app.
    if (install.appId && env.SLACK_APP_ID && install.appId !== env.SLACK_APP_ID) return 'wrong_app';

    // The Slack workspace's name is text from another product: sanitised before it is stored.
    const workspaceName = sanitizePlainText(install.teamName).slice(0, 200) || install.teamId;

    let outcome: ChatConnectOutcome;
    try {
        outcome = await runInTenantContext(ctx, async (db) => {
            const existing = (await ChatRepository.connections(db, ctx)).find((c) => c.provider === 'SLACK' && c.providerWorkspaceId === install.teamId);
            if (existing?.state === 'DISCONNECTING') return 'disconnecting' as const;
            if (existing) {
                await ChatRepository.lockConnection(db, ctx, existing.id);
                await ChatRepository.reconnect(db, ctx, existing.id, {
                    name: workspaceName,
                    token: install.botToken,
                    grantedScopes: install.scopes,
                    connectedByUserId: ctx.userId,
                });
                await logEvent(db, ctx, {
                    action: 'CHAT_CONNECTED',
                    entityType: 'ChatConnection',
                    entityId: existing.id,
                    details: 'Connected Slack again',
                    detailsJson: { category: 'entity_lifecycle', entityName: 'ChatConnection', operation: 'updated' },
                    metadata: { provider: 'SLACK', scopeCount: install.scopes.length, reconnected: true },
                });
                return 'connected' as const;
            }
            if ((await ChatRepository.countOfProvider(db, ctx, 'SLACK')) >= CHAT_CONNECTIONS_PER_PROVIDER) return 'limit' as const;
            const row = await ChatRepository.createConnected(db, ctx, {
                provider: 'SLACK',
                providerWorkspaceId: install.teamId,
                name: workspaceName,
                token: install.botToken,
                grantedScopes: install.scopes,
                connectedByUserId: ctx.userId,
            });
            await logEvent(db, ctx, {
                action: 'CHAT_CONNECTED',
                entityType: 'ChatConnection',
                entityId: row.id,
                details: 'Connected Slack',
                detailsJson: { category: 'entity_lifecycle', entityName: 'ChatConnection', operation: 'created' },
                metadata: { provider: 'SLACK', scopeCount: install.scopes.length, reconnected: false },
            });
            return 'connected' as const;
        });
    } catch (err) {
        // The Slack team is connected to another workspace (the global unique
        // index): refused, naming nothing about it (rule 3).
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') outcome = 'in_use';
        else throw err;
    }
    if (outcome !== 'connected' && outcome !== 'disconnecting') {
        // The token this install minted belongs to nobody here: removed again.
        if (outcome !== 'in_use') await uninstallSlackApp(install.botToken).catch(() => undefined);
    }
    logger.info('slack connection', { component: 'chat', tenantId: ctx.tenantId, outcome, scopeCount: install.scopes.length });
    return outcome;
}

// ─── Disconnect and the teardown ─────────────────────────────────────

/**
 * "Disconnect": DISCONNECTING, then the teardown queued. Idempotent while it
 * runs (a second disconnect queues it again).
 */
export async function disconnectChatConnection(ctx: RequestContext, connectionId: string): Promise<{ state: 'DISCONNECTING' }> {
    assertMayManageChat(ctx);
    await runInTenantContext(ctx, async (db) => {
        if (!(await ChatRepository.lockConnection(db, ctx, connectionId))) throw new NotFoundError('Chat connection not found.');
        const row = await ChatRepository.connection(db, ctx, connectionId);
        if (!row) throw new NotFoundError('Chat connection not found.');
        if (row.state === 'DISCONNECTING') return;
        await ChatRepository.markDisconnecting(db, ctx, connectionId, row.state);
        await logEvent(db, ctx, {
            action: 'CHAT_DISCONNECTED',
            entityType: 'ChatConnection',
            entityId: connectionId,
            details: 'Disconnected Slack',
            detailsJson: { category: 'status_change', entityName: 'ChatConnection', fromStatus: row.state, toStatus: 'DISCONNECTING' },
            metadata: { provider: row.provider },
        });
    });
    await enqueueChatTeardown(ctx.tenantId, connectionId);
    return { state: 'DISCONNECTING' };
}

export async function enqueueChatTeardown(tenantId: string, connectionId: string): Promise<void> {
    try {
        await enqueue('chat-teardown', { tenantId, connectionId }, { jobId: chatJobId('chat-teardown', connectionId) });
    } catch (err) {
        // The connection waits in DISCONNECTING; a second disconnect queues it again.
        logger.warn('chat teardown could not be queued', { component: 'chat', tenantId, error: err instanceof Error ? err.name : 'unknown' });
    }
}

export type ChatTeardownOutcome = 'removed' | 'not_found' | 'skipped';

/**
 * The teardown (rule 25), as the workspace's system user: Slack's
 * `apps.uninstall` first (it revokes the token; a credential Slack no longer
 * honours means the app is already gone), then the token, the channels
 * (5.4b), the links and the connection in one transaction. A throttle or an outage throws, for the
 * queue's retry; the connection stays DISCONNECTING.
 */
export async function runChatTeardown(input: { tenantId: string; connectionId: string }): Promise<ChatTeardownOutcome> {
    if (!isSlackAvailable()) return 'skipped';
    const ctx = await buildTenantSystemJobContext({ tenantId: input.tenantId, job: 'chat-teardown', discriminator: input.connectionId });
    const token = await runInTenantReadContext(ctx, async (db) => {
        const row = await ChatRepository.connection(db, ctx, input.connectionId);
        if (!row || row.state !== 'DISCONNECTING') return undefined;
        return ChatRepository.teardownTokenOf(db, ctx, input.connectionId);
    });
    if (token === undefined) return 'not_found';
    let uninstalled: 'uninstalled' | 'already_gone' | 'no_token' = 'no_token';
    if (token) uninstalled = await uninstallSlackApp(token);
    const removed = await runInTenantContext(ctx, async (db) => {
        if (!(await ChatRepository.lockConnection(db, ctx, input.connectionId))) return null;
        const channels = await ChatRepository.deleteChannelsOfConnection(db, ctx, input.connectionId);
        const links = await ChatRepository.deleteIdentitiesOfConnection(db, ctx, input.connectionId);
        const count = await ChatRepository.deleteConnection(db, ctx, input.connectionId);
        if (count === 0) return null;
        await logEvent(db, ctx, {
            action: 'CHAT_TORN_DOWN',
            entityType: 'ChatConnection',
            entityId: input.connectionId,
            details: 'Removed a Slack connection, its channels and its linked accounts',
            detailsJson: { category: 'entity_lifecycle', entityName: 'ChatConnection', operation: 'deleted' },
            metadata: { provider: 'SLACK', linkedAccountsRemoved: links, channelsRemoved: channels, uninstall: uninstalled },
        });
        return links;
    });
    logger.info('slack connection torn down', { component: 'chat', tenantId: input.tenantId, uninstall: uninstalled, removed: removed !== null });
    return removed === null ? 'not_found' : 'removed';
}

// ─── Stopped at Slack ────────────────────────────────────────────────

/**
 * Slack stopped the connection (an uninstall, a revoked token, or a call
 * refused for its credential): REMOVED_AT_PROVIDER with the token destroyed
 * in the same write, audited `CHAT_STOPPED`, and one `CHAT_CONNECTION_STOPPED`
 * bell to the holders of `integrations.manage` after the commit. Idempotent:
 * a connection already stopped changes nothing and rings nobody.
 */
export async function stopChatConnectionAtProvider(input: { tenantId: string; tenantSlug: string | null; connectionId: string; reason: ChatConnectionStopReason }): Promise<'stopped' | 'unchanged'> {
    const ctx = await buildTenantSystemJobContext({ tenantId: input.tenantId, tenantSlug: input.tenantSlug ?? undefined, job: 'chat-event', discriminator: input.connectionId });
    const stoppedAt = new Date();
    return runInTenantContext(ctx, async (db) => {
        if (!(await ChatRepository.lockConnection(db, ctx, input.connectionId))) return 'unchanged' as const;
        if ((await ChatRepository.stopAtProvider(db, ctx, input.connectionId, input.reason)) === 0) return 'unchanged' as const;
        await logEvent(db, ctx, {
            action: 'CHAT_STOPPED',
            entityType: 'ChatConnection',
            entityId: input.connectionId,
            details: 'Slack stopped the connection',
            detailsJson: { category: 'status_change', entityName: 'ChatConnection', fromStatus: 'CONNECTED', toStatus: 'REMOVED_AT_PROVIDER' },
            metadata: { provider: 'SLACK', reason: input.reason },
        });
        await createChatConnectionStoppedNotifications(db, input.tenantId, {
            connectionId: input.connectionId,
            reason: input.reason,
            stoppedAt,
            tenantSlug: input.tenantSlug,
        });
        logger.info('slack connection stopped at slack', { component: 'chat', tenantId: input.tenantId, reason: input.reason });
        return 'stopped' as const;
    });
}

/** A Slack call refused for its credential: the connection stopped through the queue (never throwing). */
export async function stopOnRefusedCredential(tenantId: string, tenantSlug: string | null, connectionId: string): Promise<void> {
    try {
        await enqueue('chat-event', { tenantId, tenantSlug, connectionId, kind: 'tokens_revoked' }, { jobId: chatJobId('chat-event', `refused-${connectionId}`) });
    } catch (err) {
        logger.warn('chat stop could not be queued', { component: 'chat', tenantId, error: err instanceof Error ? err.name : 'unknown' });
    }
}

/** What Settings → Chat offers (asked on the server). */
export function chatSettingsOffers(ctx: RequestContext): { manage: boolean } {
    return { manage: mayManageChat(ctx) };
}
