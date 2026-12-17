/**
 * Two-tenant isolation for the two tenant tables of sub-phase 5.4d, comment
 * by email: EmailCommentAddress and InboundCommentEmail (roadmap section 4).
 *
 * Every operation runs through `runInTenantContext` as tenant B, i.e. as
 * `app_user` with `app.tenant_id` = B: none may read, count, change or remove
 * tenant A's rows, or create one in A. Tenant A's rows are re-read through the
 * login role after each case, so a check cannot pass because the row was
 * never there; B reads its own rows, so the policy is not deny-all. The
 * composite keys refuse an address or a reply naming another workspace's item
 * or member even with row-level security bypassed; and the migration's CHECKs
 * and the pending replies' partial index are in the catalogue and refuse what
 * they name.
 *
 * Written in the pattern of `intake-tables-isolation.test.ts`.
 */
import type { PrismaClient } from '@prisma/client';

import type { RequestContext } from '@/app-layer/types';
import { runInTenantContext } from '@/lib/db/rls-middleware';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { seedWorkItem, seedWorkWorld } from '../helpers/work-fixture';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SUFFIX = `cmtemailiso_${Date.now()}`;
const HASH = (c: string) => c.repeat(64);

interface Side {
    tenantId: string;
    userId: string;
    workItemId: string;
    addressId: string;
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
        model: 'EmailCommentAddress',
        delegate: 'emailCommentAddress',
        update: { lastUsedAt: new Date() },
        insert: (s) => ({
            id: `planted-${s.tenantId}`,
            tenantId: s.tenantId,
            userId: s.userId,
            workItemId: s.workItemId,
            tokenHash: HASH('e'),
            expiresAt: new Date(Date.now() + 86_400_000),
        }),
    },
    {
        model: 'InboundCommentEmail',
        delegate: 'inboundCommentEmail',
        update: { attempts: 4 },
        insert: (s) => ({
            tenantId: s.tenantId,
            addressId: s.addressId,
            userId: s.userId,
            workItemId: s.workItemId,
            svixId: `planted-svix-${s.tenantId}`,
            emailId: `planted-email-${s.tenantId}`,
        }),
    },
];

describeFn('comment-by-email tables — two-tenant isolation as app_user', () => {
    let prisma: PrismaClient;
    const sides: { a?: Side; b?: Side } = {};
    let ctxB: RequestContext;

    async function seedSide(tag: string, prefix: string, hashChar: string): Promise<Side> {
        const tenant = await prisma.tenant.create({ data: { name: tag, slug: `${tag}-${SUFFIX}` } });
        const user = await prisma.user.create({ data: { email: `${tag}-${SUFFIX}@example.com` } });
        await prisma.tenantMembership.create({ data: { tenantId: tenant.id, userId: user.id, role: 'OWNER' } });
        const world = await seedWorkWorld(prisma, tenant.id, { keyPrefix: prefix });
        const item = await seedWorkItem(prisma, tenant.id, world, { title: `${tag} item`, createdByUserId: user.id, sortKey: 'a0' });
        const address = await prisma.emailCommentAddress.create({
            data: {
                id: `${tag}-address-${SUFFIX}`,
                tenantId: tenant.id,
                userId: user.id,
                workItemId: item.id,
                tokenHash: HASH(hashChar),
                expiresAt: new Date(Date.now() + 86_400_000),
            },
        });
        await prisma.inboundCommentEmail.create({
            data: { tenantId: tenant.id, addressId: address.id, userId: user.id, workItemId: item.id, svixId: `${tag}-svix-${SUFFIX}`, emailId: `${tag}-email-${SUFFIX}` },
        });
        return { tenantId: tenant.id, userId: user.id, workItemId: item.id, addressId: address.id };
    }

    const delegateOf = (db: unknown, name: string) => (db as Record<string, Delegate>)[name]!;

    const snapshotA = async () =>
        Promise.all(TABLES.map((t) => delegateOf(prisma, t.delegate).findMany({ where: { tenantId: sides.a!.tenantId }, select: { tenantId: true } })));

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        sides.a = await seedSide('a', 'AAA', 'a');
        sides.b = await seedSide('b', 'BBB', 'b');
        ctxB = makeRequestContext('OWNER', { tenantId: sides.b.tenantId, userId: sides.b.userId, requestId: 'req-comment-email-iso' });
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

    it('the migration holds its CHECKs and the pending replies\' partial index, and each refuses what it names', async () => {
        const checks = await prisma.$queryRaw<Array<{ conname: string }>>`
            SELECT conname FROM pg_constraint
             WHERE conrelid IN ('"EmailCommentAddress"'::regclass, '"InboundCommentEmail"'::regclass) AND contype = 'c' ORDER BY conname`;
        expect(checks.map((c) => c.conname)).toEqual([
            'EmailCommentAddress_expires_after_created',
            'EmailCommentAddress_token_hash_shape',
            'InboundCommentEmail_comment_when_processed',
            'InboundCommentEmail_counts_nonnegative',
            'InboundCommentEmail_outcome_codes',
            'InboundCommentEmail_outcome_with_status',
            'InboundCommentEmail_settled_at',
        ]);
        const [pending] = await prisma.$queryRaw<Array<{ def: string }>>`SELECT pg_get_indexdef('"InboundCommentEmail_pending"'::regclass) AS def`;
        expect(pending!.def).toMatch(/\("tenantId", "receivedAt"\) WHERE \(status = 'PENDING'::"InboundCommentEmailStatus"\)/);

        const b = sides.b!;
        const expiresAt = new Date(Date.now() + 86_400_000);
        await expect(
            prisma.emailCommentAddress.create({ data: { id: `c1-${SUFFIX}`, tenantId: b.tenantId, userId: b.userId, workItemId: b.workItemId, tokenHash: 'not-a-hash', expiresAt } }),
        ).rejects.toThrow(/EmailCommentAddress_token_hash_shape/);
        const reply = (data: Record<string, unknown>) =>
            prisma.inboundCommentEmail.create({
                data: { tenantId: b.tenantId, addressId: b.addressId, userId: b.userId, workItemId: b.workItemId, svixId: `c-svix-${SUFFIX}-${Math.random()}`, emailId: `c-email-${SUFFIX}-${Math.random()}`, ...data },
            });
        await expect(reply({ status: 'DROPPED', settledAt: new Date() })).rejects.toThrow(/InboundCommentEmail_outcome_with_status/);
        await expect(reply({ status: 'DROPPED', outcomeCode: 'SOMETHING_ELSE', settledAt: new Date() })).rejects.toThrow(/InboundCommentEmail_outcome_codes/);
        await expect(reply({ status: 'PROCESSED', settledAt: new Date() })).rejects.toThrow(/InboundCommentEmail_comment_when_processed/);
        await expect(reply({ status: 'PENDING', settledAt: new Date() })).rejects.toThrow(/InboundCommentEmail_settled_at/);
        await expect(reply({ attachmentsDropped: -1 })).rejects.toThrow(/InboundCommentEmail_counts_nonnegative/);
    });

    it("B's rows cannot point at A: the composite keys refuse A's item, member or address (raw client, RLS bypassed)", async () => {
        const a = sides.a!;
        const b = sides.b!;
        const expiresAt = new Date(Date.now() + 86_400_000);
        await expect(
            prisma.emailCommentAddress.create({ data: { id: `x1-${SUFFIX}`, tenantId: b.tenantId, userId: b.userId, workItemId: a.workItemId, tokenHash: HASH('1'), expiresAt } }),
        ).rejects.toThrow();
        await expect(
            prisma.emailCommentAddress.create({ data: { id: `x2-${SUFFIX}`, tenantId: b.tenantId, userId: a.userId, workItemId: b.workItemId, tokenHash: HASH('2'), expiresAt } }),
        ).rejects.toThrow();
        await expect(
            prisma.inboundCommentEmail.create({
                data: { tenantId: b.tenantId, addressId: a.addressId, userId: b.userId, workItemId: b.workItemId, svixId: `x-svix-${SUFFIX}`, emailId: `x-email-${SUFFIX}` },
            }),
        ).rejects.toThrow();
        await expect(
            prisma.inboundCommentEmail.create({
                data: { tenantId: b.tenantId, addressId: b.addressId, userId: b.userId, workItemId: a.workItemId, svixId: `y-svix-${SUFFIX}`, emailId: `y-email-${SUFFIX}` },
            }),
        ).rejects.toThrow();
    });
});
