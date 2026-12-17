/**
 * The chat tables' one module of queries (sub-phase 5.4a; ADR 0022):
 * `ChatConnection`, `ChatIdentity` and (5.4b) `ChatChannel`. Every tenant read and write filters by
 * `tenantId`; the two global reads, a connection by its Slack team and a
 * Slack act's connection, link and member (`slackActorOf`), run only under
 * `runWithoutRls({ reason: 'webhook-ingest' })` from the receivers. The bot
 * token is read only by `tokenOf` and `slackActorOf`, which hands the stored
 * ciphertext to its caller to decrypt with the workspace's key.
 *
 * Written fresh for Islestone.
 */
import type { ChatChannelRemovalReason, ChatConnectionState, ChatConnectionStopReason, ChatProvider, Prisma } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
import type { RequestContext } from '../types';

type Ctx = Pick<RequestContext, 'tenantId'>;

/** {@link ChatRepository.slackActorOf}'s row: enums as text, the token as stored. */
export interface SlackActorRow {
    connectionId: string;
    tenantId: string;
    state: string;
    tokenEncrypted: string | null;
    tenantSlug: string;
    tenantDeletedAt: Date | null;
    identityId: string | null;
    userId: string | null;
    memberRole: string | null;
    memberStatus: string | null;
    customRoleId: string | null;
    customRoleBaseRole: string | null;
    customRoleGrantsJson: unknown;
}

/** At most this many connections of one provider a workspace (the map's "The switches and the gate"). */
export const CHAT_CONNECTIONS_PER_PROVIDER = 5;
/** A page of a connection's linked accounts. */
export const CHAT_IDENTITY_PAGE = 50;
/** At most this many chat channels a workspace (5.4b; an owner question, `docs/porting/maps/5.4.md`). */
export const CHAT_CHANNELS_PER_WORKSPACE = 50;

const channelSelect = {
    id: true,
    connectionId: true,
    providerChannelId: true,
    nameEncrypted: true,
    sharedOutside: true,
    status: true,
    removalReason: true,
    addedByUserId: true,
    version: true,
    createdAt: true,
    connection: { select: { provider: true, state: true } },
} satisfies Prisma.ChatChannelSelect;

export type ChatChannelRow = Prisma.ChatChannelGetPayload<{ select: typeof channelSelect }>;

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

    /**
     * A Slack act's whole read, in ONE statement before the workspace is known
     * (owner decision 783: the reads before `views.open` are at most four), under
     * `webhook-ingest`: the connection a Slack team names with its workspace's
     * slug and liveness, its bot token as stored (decrypted by the caller with
     * `tenantFieldDecrypter`, since a raw read is invisible to the extension),
     * and the Slack user's link with its member's role, status and custom role,
     * exactly the columns `resolveMemberContext` reads. The link's columns are
     * NULL for a Slack user with no link, the member's for a link whose
     * membership is gone.
     */
    static async slackActorOf(db: PrismaTx, providerWorkspaceId: string, providerUserId: string): Promise<SlackActorRow | null> {
        const rows = await db.$queryRaw<SlackActorRow[]>`
            SELECT c."id" AS "connectionId", c."tenantId", c."state"::text AS "state", c."tokenEncrypted",
                   t."slug" AS "tenantSlug", t."deletedAt" AS "tenantDeletedAt",
                   i."id" AS "identityId", i."userId",
                   m."role"::text AS "memberRole", m."status"::text AS "memberStatus",
                   r."id" AS "customRoleId", r."baseRole"::text AS "customRoleBaseRole", r."grantsJson" AS "customRoleGrantsJson"
              FROM "ChatConnection" c
              JOIN "Tenant" t ON t."id" = c."tenantId"
              LEFT JOIN "ChatIdentity" i
                     ON i."connectionId" = c."id" AND i."tenantId" = c."tenantId" AND i."providerUserId" = ${providerUserId}
              LEFT JOIN "TenantMembership" m ON m."tenantId" = i."tenantId" AND m."userId" = i."userId"
              LEFT JOIN "TenantCustomRole" r ON r."id" = m."customRoleId"
             WHERE c."provider" = 'SLACK'::"ChatProvider" AND c."providerWorkspaceId" = ${providerWorkspaceId}
             LIMIT 1`;
        return rows[0] ?? null;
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

    // ─── Channels (5.4b) ─────────────────────────────────────────────

    /** The workspace's chat channels, oldest first, at most `CHAT_CHANNELS_PER_WORKSPACE`. */
    static async channels(db: PrismaTx, ctx: Ctx): Promise<ChatChannelRow[]> {
        return db.chatChannel.findMany({
            where: { tenantId: ctx.tenantId },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: CHAT_CHANNELS_PER_WORKSPACE,
            select: channelSelect,
        });
    }

    /** The named channels of the workspace (a rule's, at most five). */
    static async channelsByIds(db: PrismaTx, ctx: Ctx, ids: readonly string[]): Promise<ChatChannelRow[]> {
        if (ids.length === 0) return [];
        return db.chatChannel.findMany({
            where: { tenantId: ctx.tenantId, id: { in: [...ids] } },
            orderBy: { id: 'asc' },
            take: CHAT_CHANNELS_PER_WORKSPACE,
            select: channelSelect,
        });
    }

    static async channel(db: PrismaTx, ctx: Ctx, id: string): Promise<ChatChannelRow | null> {
        return db.chatChannel.findFirst({ where: { id, tenantId: ctx.tenantId }, select: channelSelect });
    }

    /** A connection's row for one Slack channel, whatever its state. */
    static async channelOfProvider(db: PrismaTx, ctx: Ctx, connectionId: string, providerChannelId: string): Promise<ChatChannelRow | null> {
        return db.chatChannel.findFirst({ where: { tenantId: ctx.tenantId, connectionId, providerChannelId }, select: channelSelect });
    }

    static async countChannels(db: PrismaTx, ctx: Ctx): Promise<number> {
        return db.chatChannel.count({ where: { tenantId: ctx.tenantId } });
    }

    /** The channel row locked for a change (`FOR UPDATE`). */
    static async lockChannel(db: PrismaTx, ctx: Ctx, id: string): Promise<boolean> {
        const rows = await db.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "ChatChannel" WHERE "id" = ${id} AND "tenantId" = ${ctx.tenantId} FOR UPDATE`;
        return rows.length === 1;
    }

    static async createChannel(db: PrismaTx, ctx: Ctx, data: { connectionId: string; providerChannelId: string; name: string; addedByUserId: string }) {
        return db.chatChannel.create({
            data: {
                tenantId: ctx.tenantId,
                connectionId: data.connectionId,
                providerChannelId: data.providerChannelId,
                nameEncrypted: data.name,
                addedByUserId: data.addedByUserId,
            },
            select: { id: true },
        });
    }

    /** A channel added again: enabled, internal, its name and adder as now. */
    static async enableChannel(db: PrismaTx, ctx: Ctx, id: string, data: { name: string; addedByUserId: string }): Promise<number> {
        const result = await db.chatChannel.updateMany({
            where: { id, tenantId: ctx.tenantId },
            data: { status: 'ENABLED', removalReason: null, sharedOutside: false, nameEncrypted: data.name, addedByUserId: data.addedByUserId, version: { increment: 1 } },
        });
        return result.count;
    }

    /** Slack's answer removed it: REMOVED with the reason, once (an ENABLED row only). */
    static async markChannelRemoved(db: PrismaTx, ctx: Ctx, id: string, reason: ChatChannelRemovalReason): Promise<number> {
        const result = await db.chatChannel.updateMany({
            where: { id, tenantId: ctx.tenantId, status: 'ENABLED' },
            data: { status: 'REMOVED', removalReason: reason, version: { increment: 1 } },
        });
        return result.count;
    }

    /** Slack said it is shared outside: no post until a person adds it again, once (C15). */
    static async markChannelShared(db: PrismaTx, ctx: Ctx, id: string): Promise<number> {
        const result = await db.chatChannel.updateMany({
            where: { id, tenantId: ctx.tenantId, status: 'ENABLED', sharedOutside: false },
            data: { sharedOutside: true, version: { increment: 1 } },
        });
        return result.count;
    }

    static async deleteChannel(db: PrismaTx, ctx: Ctx, id: string): Promise<number> {
        const result = await db.chatChannel.deleteMany({ where: { id, tenantId: ctx.tenantId } });
        return result.count;
    }

    /** Every channel of a connection (the teardown, before the connection); the count. */
    static async deleteChannelsOfConnection(db: PrismaTx, ctx: Ctx, connectionId: string): Promise<number> {
        const result = await db.chatChannel.deleteMany({ where: { tenantId: ctx.tenantId, connectionId } });
        return result.count;
    }
}
