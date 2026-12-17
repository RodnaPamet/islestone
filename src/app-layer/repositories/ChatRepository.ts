/**
 * The chat tables' one module of queries (sub-phase 5.4a; ADR 0022):
 * `ChatConnection` and `ChatIdentity`. Every tenant read and write filters by
 * `tenantId`; the one global read, a connection by its Slack team, runs only
 * under `runWithoutRls({ reason: 'webhook-ingest' })` from the receivers and
 * never selects the token. The bot token is read only by `tokenOf`.
 *
 * Written fresh for Islestone.
 */
import type { ChatConnectionState, ChatConnectionStopReason, ChatProvider, Prisma } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
import type { RequestContext } from '../types';

type Ctx = Pick<RequestContext, 'tenantId'>;

/** At most this many connections of one provider a workspace (the map's "The switches and the gate"). */
export const CHAT_CONNECTIONS_PER_PROVIDER = 5;
/** A page of a connection's linked accounts. */
export const CHAT_IDENTITY_PAGE = 50;

const connectionSelect = {
    id: true,
    provider: true,
    providerWorkspaceId: true,
    nameEncrypted: true,
    grantedScopes: true,
    state: true,
    stopReason: true,
    connectedByUserId: true,
    lastReceivedAt: true,
    version: true,
    createdAt: true,
} satisfies Prisma.ChatConnectionSelect;

export type ChatConnectionRow = Prisma.ChatConnectionGetPayload<{ select: typeof connectionSelect }>;

export class ChatRepository {
    // ─── Connections ─────────────────────────────────────────────────

    /** The workspace's connections, newest first (at most five a provider, so a short list). */
    static async connections(db: PrismaTx, ctx: Ctx): Promise<ChatConnectionRow[]> {
        return db.chatConnection.findMany({
            where: { tenantId: ctx.tenantId },
            orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
            take: CHAT_CONNECTIONS_PER_PROVIDER * 2,
            select: connectionSelect,
        });
    }

    static async connection(db: PrismaTx, ctx: Ctx, id: string): Promise<ChatConnectionRow | null> {
        return db.chatConnection.findFirst({ where: { id, tenantId: ctx.tenantId }, select: connectionSelect });
    }

    /** The connection row locked for a state change (`FOR UPDATE`). */
    static async lockConnection(db: PrismaTx, ctx: Ctx, id: string): Promise<boolean> {
        const rows = await db.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "ChatConnection" WHERE "id" = ${id} AND "tenantId" = ${ctx.tenantId} FOR UPDATE`;
        return rows.length === 1;
    }

    static async countOfProvider(db: PrismaTx, ctx: Ctx, provider: ChatProvider): Promise<number> {
        return db.chatConnection.count({ where: { tenantId: ctx.tenantId, provider } });
    }

    /**
     * A connection by its provider's workspace, across workspaces: the
     * receivers' one pre-workspace read (under `webhook-ingest`), and the
     * install's check that a Slack team belongs to one workspace. No token.
     */
    static async byProviderWorkspace(db: PrismaTx, provider: ChatProvider, providerWorkspaceId: string) {
        return db.chatConnection.findUnique({
            where: { provider_providerWorkspaceId: { provider, providerWorkspaceId } },
            select: { id: true, tenantId: true, state: true, tenant: { select: { slug: true, deletedAt: true } } },
        });
    }

    /** The decrypted bot token of a CONNECTED connection, or null. */
    static async tokenOf(db: PrismaTx, ctx: Ctx, id: string): Promise<string | null> {
        const row = await db.chatConnection.findFirst({ where: { id, tenantId: ctx.tenantId, state: 'CONNECTED' }, select: { tokenEncrypted: true } });
        return row?.tokenEncrypted ?? null;
    }

    static async createConnected(
        db: PrismaTx,
        ctx: Ctx,
        data: { provider: ChatProvider; providerWorkspaceId: string; name: string; token: string; grantedScopes: string[]; connectedByUserId: string },
    ) {
        return db.chatConnection.create({
            data: {
                tenantId: ctx.tenantId,
                provider: data.provider,
                providerWorkspaceId: data.providerWorkspaceId,
                nameEncrypted: data.name,
                tokenEncrypted: data.token,
                grantedScopes: data.grantedScopes,
                state: 'CONNECTED',
                connectedByUserId: data.connectedByUserId,
            },
            select: { id: true },
        });
    }

    /** A reinstall into the same workspace: the connection connected again with the new token. */
    static async reconnect(db: PrismaTx, ctx: Ctx, id: string, data: { name: string; token: string; grantedScopes: string[]; connectedByUserId: string }): Promise<number> {
        const result = await db.chatConnection.updateMany({
            where: { id, tenantId: ctx.tenantId, state: { in: ['CONNECTED', 'REMOVED_AT_PROVIDER'] } },
            data: {
                nameEncrypted: data.name,
                tokenEncrypted: data.token,
                grantedScopes: data.grantedScopes,
                state: 'CONNECTED',
                stopReason: null,
                connectedByUserId: data.connectedByUserId,
                version: { increment: 1 },
            },
        });
        return result.count;
    }

    /** Slack stopped it (uninstalled, token revoked): the token destroyed in the same write. */
    static async stopAtProvider(db: PrismaTx, ctx: Ctx, id: string, reason: ChatConnectionStopReason): Promise<number> {
        const result = await db.chatConnection.updateMany({
            where: { id, tenantId: ctx.tenantId, state: 'CONNECTED' },
            data: { state: 'REMOVED_AT_PROVIDER', stopReason: reason, tokenEncrypted: null, version: { increment: 1 } },
        });
        return result.count;
    }

    /** A person disconnected it: DISCONNECTING, the token kept for the teardown's `apps.uninstall`. */
    static async markDisconnecting(db: PrismaTx, ctx: Ctx, id: string, from: ChatConnectionState): Promise<number> {
        const result = await db.chatConnection.updateMany({
            where: { id, tenantId: ctx.tenantId, state: from },
            data: { state: 'DISCONNECTING', stopReason: null, version: { increment: 1 } },
        });
        return result.count;
    }

    /** The teardown's token: a DISCONNECTING connection's, or null once destroyed. */
    static async teardownTokenOf(db: PrismaTx, ctx: Ctx, id: string): Promise<string | null> {
        const row = await db.chatConnection.findFirst({ where: { id, tenantId: ctx.tenantId, state: 'DISCONNECTING' }, select: { tokenEncrypted: true } });
        return row?.tokenEncrypted ?? null;
    }

    static async deleteConnection(db: PrismaTx, ctx: Ctx, id: string): Promise<number> {
        const result = await db.chatConnection.deleteMany({ where: { id, tenantId: ctx.tenantId, state: 'DISCONNECTING' } });
        return result.count;
    }

    static async touchReceived(db: PrismaTx, ctx: Ctx, id: string, at: Date): Promise<void> {
        // At most once a minute: the column says when the connection was last
        // used, and a write per act would contend on the row for nothing.
        await db.chatConnection.updateMany({
            where: {
                id,
                tenantId: ctx.tenantId,
                OR: [{ lastReceivedAt: null }, { lastReceivedAt: { lt: new Date(at.getTime() - 60_000) } }],
            },
            data: { lastReceivedAt: at },
        });
    }

    // ─── Linked accounts ─────────────────────────────────────────────

    /** A Slack user's link in a connection (the acts' read). */
    static async identityOfProviderUser(db: PrismaTx, ctx: Ctx, connectionId: string, providerUserId: string) {
        return db.chatIdentity.findUnique({
            where: { connectionId_providerUserId: { connectionId, providerUserId } },
            select: { id: true, tenantId: true, userId: true, connectionId: true },
        }).then((row) => (row && row.tenantId === ctx.tenantId ? row : null));
    }

    /** The member's own links, at most one a connection. */
    static async identitiesOfUser(db: PrismaTx, ctx: Ctx, userId: string) {
        return db.chatIdentity.findMany({
            where: { tenantId: ctx.tenantId, userId },
            orderBy: [{ linkedAt: 'desc' }, { id: 'asc' }],
            take: CHAT_CONNECTIONS_PER_PROVIDER * 2,
            select: { id: true, connectionId: true, linkedAt: true, lastActedAt: true },
        });
    }

    static async identity(db: PrismaTx, ctx: Ctx, id: string) {
        return db.chatIdentity.findFirst({ where: { id, tenantId: ctx.tenantId }, select: { id: true, connectionId: true, userId: true } });
    }

    /** A page of a connection's links, oldest first, keyset on (linkedAt, id). */
    static async identitiesOfConnection(db: PrismaTx, ctx: Ctx, connectionId: string, after: { linkedAt: Date; id: string } | null) {
        return db.chatIdentity.findMany({
            where: {
                tenantId: ctx.tenantId,
                connectionId,
                ...(after ? { OR: [{ linkedAt: { gt: after.linkedAt } }, { linkedAt: after.linkedAt, id: { gt: after.id } }] } : {}),
            },
            orderBy: [{ linkedAt: 'asc' }, { id: 'asc' }],
            take: CHAT_IDENTITY_PAGE + 1,
            select: { id: true, userId: true, linkedAt: true, lastActedAt: true },
        });
    }

    /** How many members each connection has linked. */
    static async identityCounts(db: PrismaTx, ctx: Ctx, connectionIds: readonly string[]): Promise<Map<string, number>> {
        if (connectionIds.length === 0) return new Map();
        const rows = await db.chatIdentity.groupBy({ by: ['connectionId'], where: { tenantId: ctx.tenantId, connectionId: { in: [...connectionIds] } }, _count: { _all: true } });
        return new Map(rows.map((r) => [r.connectionId, r._count._all]));
    }

    static async createIdentity(db: PrismaTx, ctx: Ctx, data: { connectionId: string; userId: string; providerUserId: string }) {
        return db.chatIdentity.create({ data: { tenantId: ctx.tenantId, ...data }, select: { id: true } });
    }

    static async deleteIdentity(db: PrismaTx, ctx: Ctx, id: string): Promise<number> {
        const result = await db.chatIdentity.deleteMany({ where: { id, tenantId: ctx.tenantId } });
        return result.count;
    }

    /** Every link of a member in the workspace ("Sign out of all sessions", decision 705); the ids it removed. */
    static async deleteIdentitiesOfUser(db: PrismaTx, ctx: Ctx, userId: string): Promise<string[]> {
        const rows = await db.chatIdentity.findMany({ where: { tenantId: ctx.tenantId, userId }, take: CHAT_CONNECTIONS_PER_PROVIDER * 2, select: { id: true } });
        if (rows.length === 0) return [];
        await db.chatIdentity.deleteMany({ where: { tenantId: ctx.tenantId, id: { in: rows.map((r) => r.id) } } });
        return rows.map((r) => r.id);
    }

    /** The members' links in the workspace (an admin's "Revoke all sessions"); the count. */
    static async deleteIdentitiesOfUsers(db: PrismaTx, ctx: Ctx, userIds: readonly string[]): Promise<number> {
        if (userIds.length === 0) return 0;
        const result = await db.chatIdentity.deleteMany({ where: { tenantId: ctx.tenantId, userId: { in: [...userIds] } } });
        return result.count;
    }

    /**
     * The workspaces a person has a link in, across workspaces: read only
     * under `runWithoutRls({ reason: 'cross-tenant-sweep' })` by
     * `endChatLinksOfPerson`, ids only.
     */
    static async workspacesLinkedBy(db: PrismaTx, userId: string): Promise<string[]> {
        const rows = await db.chatIdentity.findMany({ where: { userId }, distinct: ['tenantId'], orderBy: { tenantId: 'asc' }, take: 200, select: { tenantId: true } });
        return rows.map((r) => r.tenantId);
    }

    /** Every link of a connection (the teardown); the count. */
    static async deleteIdentitiesOfConnection(db: PrismaTx, ctx: Ctx, connectionId: string): Promise<number> {
        const result = await db.chatIdentity.deleteMany({ where: { tenantId: ctx.tenantId, connectionId } });
        return result.count;
    }

    static async touchActed(db: PrismaTx, ctx: Ctx, id: string, at: Date): Promise<void> {
        await db.chatIdentity.updateMany({ where: { id, tenantId: ctx.tenantId }, data: { lastActedAt: at } });
    }
}
