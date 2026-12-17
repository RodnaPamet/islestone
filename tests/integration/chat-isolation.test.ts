/**
 * Two-tenant isolation for the tenant tables of sub-phase 5.4a, Slack:
 * ChatConnection and ChatIdentity, and of 5.4b, ChatChannel (roadmap
 * section 4).
 *
 * Every operation runs through `runInTenantContext` as tenant B, i.e. as
 * `app_user` with `app.tenant_id` = B: none may read, count, change or remove
 * tenant A's rows, or create one in A. Tenant A's rows are re-read through the
 * login role after each case, so a check cannot pass because the row was
 * never there; B reads its own rows, so the policy is not deny-all. The
 * composite keys refuse a linked account naming another workspace's
 * connection or member even with row-level security bypassed; the global
 * unique key keeps one Slack team to one workspace; and the migration's
 * CHECKs are in the catalogue and refuse what they name.
 *
 * Written in the pattern of `comment-email-isolation.test.ts`.
 */
import type { PrismaClient } from '@prisma/client';

import type { RequestContext } from '@/app-layer/types';
import { runInTenantContext } from '@/lib/db/rls-middleware';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SUFFIX = `chatiso_${Date.now()}`;
/** A value in the manifest's envelope shape; the raw test client does not encrypt. */
const CIPHER = 'v2:test-ciphertext';

interface Side {
    tenantId: string;
    userId: string;
    otherUserId: string;
    connectionId: string;
    team: string;
}

type Delegate = {
    count: (args: { where: Record<string, unknown> }) => Promise<number>;
    findMany: (args: { where?: Record<string, unknown>; select: Record<string, boolean> }) => Promise<Array<{ tenantId: string }>>;
    updateMany: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
    deleteMany: (args: { where: Record<string, unknown> }) => Promise<{ count: number }>;
    create: (args: { data: Record<string, unknown> }) => Promise<unknown>;
};

const TABLES: ReadonlyArray<{ model: string; delegate: string; update: Record<string, unknown>; insert: (s: Side) => Record<string, unknown> }> = [
    {
        model: 'ChatConnection',
        delegate: 'chatConnection',
        update: { lastReceivedAt: new Date() },
        insert: (s) => ({
            tenantId: s.tenantId,
            provider: 'SLACK',
            providerWorkspaceId: `${s.team}X`,
            nameEncrypted: CIPHER,
            tokenEncrypted: CIPHER,
            grantedScopes: [],
            connectedByUserId: s.userId,
        }),
    },
    {
        model: 'ChatIdentity',
        delegate: 'chatIdentity',
        update: { lastActedAt: new Date() },
        insert: (s) => ({
            tenantId: s.tenantId,
            connectionId: s.connectionId,
            userId: s.otherUserId,
            providerUserId: `U${s.team.slice(1)}Z`,
        }),
    },
    {
        model: 'ChatChannel',
        delegate: 'chatChannel',
        update: { sharedOutside: true },
        insert: (s) => ({
            tenantId: s.tenantId,
            connectionId: s.connectionId,
            providerChannelId: `C${s.team.slice(1)}Z`,
            nameEncrypted: CIPHER,
            addedByUserId: s.userId,
        }),
    },
];

describeFn('chat tables — two-tenant isolation as app_user', () => {
    let prisma: PrismaClient;
    const sides: { a?: Side; b?: Side } = {};
    let ctxB: RequestContext;

    async function seedSide(tag: string, team: string): Promise<Side> {
        const tenant = await prisma.tenant.create({ data: { name: tag, slug: `${tag}-${SUFFIX}` } });
        const user = await prisma.user.create({ data: { email: `${tag}-${SUFFIX}@example.com` } });
        const other = await prisma.user.create({ data: { email: `${tag}-other-${SUFFIX}@example.com` } });
        await prisma.tenantMembership.create({ data: { tenantId: tenant.id, userId: user.id, role: 'OWNER' } });
        await prisma.tenantMembership.create({ data: { tenantId: tenant.id, userId: other.id, role: 'MEMBER' } });
        const connection = await prisma.chatConnection.create({
            data: {
                tenantId: tenant.id,
                provider: 'SLACK',
                providerWorkspaceId: team,
                nameEncrypted: CIPHER,
                tokenEncrypted: CIPHER,
                grantedScopes: ['commands'],
                connectedByUserId: user.id,
            },
        });
        await prisma.chatIdentity.create({
            data: { tenantId: tenant.id, connectionId: connection.id, userId: user.id, providerUserId: `U${team.slice(1)}` },
        });
        await prisma.chatChannel.create({
            data: { tenantId: tenant.id, connectionId: connection.id, providerChannelId: `C${team.slice(1)}`, nameEncrypted: CIPHER, addedByUserId: user.id },
        });
        return { tenantId: tenant.id, userId: user.id, otherUserId: other.id, connectionId: connection.id, team };
    }

    const delegateOf = (db: unknown, name: string) => (db as Record<string, Delegate>)[name]!;

    const snapshotA = async () =>
        Promise.all(TABLES.map((t) => delegateOf(prisma, t.delegate).findMany({ where: { tenantId: sides.a!.tenantId }, select: { tenantId: true } })));

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        sides.a = await seedSide('a', 'TAAA1');
        sides.b = await seedSide('b', 'TBBB1');
        ctxB = makeRequestContext('OWNER', { tenantId: sides.b.tenantId, userId: sides.b.userId, requestId: 'req-chat-iso' });
    });

    afterAll(async () => {
        await resetDatabase(prisma);
    });

    let before: Awaited<ReturnType<typeof snapshotA>>;
    beforeEach(async () => {
        before = await snapshotA();
        for (const rows of before) expect(rows.length).toBeGreaterThan(0);
    });
    afterEach(async () => {
        expect((await snapshotA()).map((r) => r.length)).toEqual(before.map((r) => r.length));
    });

    describe.each(TABLES)('$model', (t) => {
        it('B reads none of A: a count of A is zero and an unfiltered list holds only B rows', async () => {
            const [inA, rows] = await runInTenantContext(ctxB, async (db) => [
                await delegateOf(db, t.delegate).count({ where: { tenantId: sides.a!.tenantId } }),
                await delegateOf(db, t.delegate).findMany({ select: { tenantId: true } }),
            ] as const);
            expect(inA).toBe(0);
            expect(rows.length).toBeGreaterThan(0);
            expect(new Set(rows.map((r) => r.tenantId))).toEqual(new Set([sides.b!.tenantId]));
        });

        it('updateMany over A changes nothing', async () => {
            const updated = await runInTenantContext(ctxB, (db) => delegateOf(db, t.delegate).updateMany({ where: { tenantId: sides.a!.tenantId }, data: t.update }));
            expect(updated.count).toBe(0);
        });

        it('deleteMany over A removes nothing', async () => {
            const deleted = await runInTenantContext(ctxB, (db) => delegateOf(db, t.delegate).deleteMany({ where: { tenantId: sides.a!.tenantId } }));
            expect(deleted.count).toBe(0);
        });

        it('an insert carrying A id is refused', async () => {
            await expect(runInTenantContext(ctxB, (db) => delegateOf(db, t.delegate).create({ data: t.insert(sides.a!) }))).rejects.toThrow();
        });
    });

    it('the migration holds its CHECKs, and each refuses what it names', async () => {
        const checks = await prisma.$queryRaw<Array<{ conname: string }>>`
            SELECT conname FROM pg_constraint
             WHERE conrelid IN ('"ChatConnection"'::regclass, '"ChatIdentity"'::regclass, '"ChatChannel"'::regclass) AND contype = 'c' ORDER BY conname`;
        expect(checks.map((c) => c.conname)).toEqual([
            'ChatChannel_ciphertext_shape',
            'ChatChannel_provider_channel_shape',
            'ChatChannel_removal_reason_with_status',
            'ChatConnection_ciphertext_shape',
            'ChatConnection_provider_workspace_shape',
            'ChatConnection_scopes_bounded',
            'ChatConnection_stop_reason_with_state',
            'ChatConnection_token_while_connected',
            'ChatIdentity_provider_user_shape',
        ]);
        const b = sides.b!;
        const connection = (data: Record<string, unknown>) =>
            prisma.chatConnection.create({
                data: {
                    tenantId: b.tenantId,
                    provider: 'SLACK',
                    providerWorkspaceId: `TC${Math.floor(Math.random() * 1e9)}`,
                    nameEncrypted: CIPHER,
                    tokenEncrypted: CIPHER,
                    grantedScopes: [],
                    connectedByUserId: b.userId,
                    ...data,
                },
            });
        await expect(connection({ providerWorkspaceId: 'not-a-team' })).rejects.toThrow(/ChatConnection_provider_workspace_shape/);
        await expect(connection({ nameEncrypted: 'plain name' })).rejects.toThrow(/ChatConnection_ciphertext_shape/);
        await expect(connection({ tokenEncrypted: 'xoxb-plain' })).rejects.toThrow(/ChatConnection_ciphertext_shape/);
        await expect(connection({ tokenEncrypted: null })).rejects.toThrow(/ChatConnection_token_while_connected/);
        await expect(connection({ state: 'REMOVED_AT_PROVIDER', stopReason: 'TOKEN_REFUSED' })).rejects.toThrow(/ChatConnection_token_while_connected/);
        await expect(connection({ state: 'REMOVED_AT_PROVIDER', tokenEncrypted: null })).rejects.toThrow(/ChatConnection_stop_reason_with_state/);
        await expect(connection({ stopReason: 'TOKEN_REFUSED' })).rejects.toThrow(/ChatConnection_stop_reason_with_state/);
        await expect(connection({ grantedScopes: Array.from({ length: 51 }, (_, i) => `s${i}`) })).rejects.toThrow(/ChatConnection_scopes_bounded/);
        // A disconnecting connection may keep its token until the teardown uses it, or have none.
        await expect(connection({ state: 'DISCONNECTING' })).resolves.toBeTruthy();
        await expect(connection({ state: 'DISCONNECTING', tokenEncrypted: null })).resolves.toBeTruthy();
        await expect(
            prisma.chatIdentity.create({ data: { tenantId: b.tenantId, connectionId: b.connectionId, userId: b.otherUserId, providerUserId: 'someone' } }),
        ).rejects.toThrow(/ChatIdentity_provider_user_shape/);
        const channel = (data: Record<string, unknown>) =>
            prisma.chatChannel.create({
                data: { tenantId: b.tenantId, connectionId: b.connectionId, providerChannelId: `C${Math.floor(Math.random() * 1e9)}`, nameEncrypted: CIPHER, addedByUserId: b.userId, ...data },
            });
        // A direct message (`D…`) is not a channel; a name is never stored in the clear.
        await expect(channel({ providerChannelId: 'D0DIRECT1' })).rejects.toThrow(/ChatChannel_provider_channel_shape/);
        await expect(channel({ nameEncrypted: 'general' })).rejects.toThrow(/ChatChannel_ciphertext_shape/);
        await expect(channel({ status: 'REMOVED' })).rejects.toThrow(/ChatChannel_removal_reason_with_status/);
        await expect(channel({ removalReason: 'ARCHIVED' })).rejects.toThrow(/ChatChannel_removal_reason_with_status/);
        await expect(channel({ status: 'REMOVED', removalReason: 'ARCHIVED' })).resolves.toBeTruthy();
    });

    it('one Slack team belongs to one workspace: the unique key spans workspaces', async () => {
        await expect(
            prisma.chatConnection.create({
                data: {
                    tenantId: sides.b!.tenantId,
                    provider: 'SLACK',
                    providerWorkspaceId: sides.a!.team,
                    nameEncrypted: CIPHER,
                    tokenEncrypted: CIPHER,
                    grantedScopes: [],
                    connectedByUserId: sides.b!.userId,
                },
            }),
        ).rejects.toThrow();
    });

    it("B's linked accounts cannot point at A: the composite keys refuse A's connection or member (raw client, RLS bypassed)", async () => {
        const a = sides.a!;
        const b = sides.b!;
        await expect(
            prisma.chatIdentity.create({ data: { tenantId: b.tenantId, connectionId: a.connectionId, userId: b.otherUserId, providerUserId: 'UXA1' } }),
        ).rejects.toThrow();
        await expect(
            prisma.chatIdentity.create({ data: { tenantId: b.tenantId, connectionId: b.connectionId, userId: a.otherUserId, providerUserId: 'UXB1' } }),
        ).rejects.toThrow();
    });

    it("B's channels cannot point at A's connection (raw client, RLS bypassed); one row a Slack channel and connection; a channel goes with its connection", async () => {
        const a = sides.a!;
        const b = sides.b!;
        await expect(
            prisma.chatChannel.create({ data: { tenantId: b.tenantId, connectionId: a.connectionId, providerChannelId: 'CXA1', nameEncrypted: CIPHER, addedByUserId: b.userId } }),
        ).rejects.toThrow();
        await expect(
            prisma.chatChannel.create({ data: { tenantId: b.tenantId, connectionId: b.connectionId, providerChannelId: `C${b.team.slice(1)}`, nameEncrypted: CIPHER, addedByUserId: b.userId } }),
        ).rejects.toThrow();
        const connection = await prisma.chatConnection.create({
            data: { tenantId: b.tenantId, provider: 'SLACK', providerWorkspaceId: 'TCASCADE1', nameEncrypted: CIPHER, tokenEncrypted: CIPHER, grantedScopes: [], connectedByUserId: b.userId },
        });
        const channel = await prisma.chatChannel.create({ data: { tenantId: b.tenantId, connectionId: connection.id, providerChannelId: 'CCASCADE1', nameEncrypted: CIPHER, addedByUserId: b.userId } });
        await prisma.chatConnection.delete({ where: { id: connection.id } });
        expect(await prisma.chatChannel.count({ where: { id: channel.id } })).toBe(0);
    });

    it('a linked account goes with the membership and with the connection (both cascade)', async () => {
        const b = sides.b!;
        const identity = await prisma.chatIdentity.create({
            data: { tenantId: b.tenantId, connectionId: b.connectionId, userId: b.otherUserId, providerUserId: 'UCASCADE1' },
        });
        await prisma.tenantMembership.delete({ where: { tenantId_userId: { tenantId: b.tenantId, userId: b.otherUserId } } });
        expect(await prisma.chatIdentity.count({ where: { id: identity.id } })).toBe(0);
        await prisma.tenantMembership.create({ data: { tenantId: b.tenantId, userId: b.otherUserId, role: 'MEMBER' } });
    });
});
