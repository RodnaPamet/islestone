/**
 * Two-tenant isolation for the six tenant tables of sub-phase 5.5a (roadmap
 * section 4; docs/imports.md): ImportSource, WorkImport, ImportStagedEntity,
 * ImportedEntity, ImportedChange and ImportPersonMatch.
 *
 * Every operation runs through `runInTenantContext` as tenant B, i.e. as
 * `app_user` with `app.tenant_id` = B: none may read, count, change or remove
 * tenant A's rows, or create one in A. Tenant A's rows are re-read through the
 * login role after each case, so a check cannot pass because the row was
 * never there; B reads its own rows, so the policy is not deny-all. A source,
 * an import and an imported entity are never deleted by `app_user` (their
 * rows are the record of what an import did), and an imported change is
 * write-once: `app_user` holds SELECT, INSERT and UPDATE of its ciphertext
 * alone, and its trigger admits only the key rotations' re-wrap.
 *
 * Written in the pattern of `intake-tables-isolation.test.ts`. The encrypted
 * columns are planted as ciphertext-shaped text (the test client carries no
 * field encryption; the CHECKs ask for the `v2:` shape only).
 */
import type { PrismaClient } from '@prisma/client';

import type { RequestContext } from '@/app-layer/types';
import { runInTenantContext } from '@/lib/db/rls-middleware';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { seedWorkItem, seedWorkWorld, type WorkWorld } from '../helpers/work-fixture';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SUFFIX = `importiso_${Date.now()}`;
const CIPHER = 'v2:planted';
const HASH = 'a'.repeat(64);

interface Side {
    tenantId: string;
    userId: string;
    world: WorkWorld;
    itemId: string;
    sourceId: string;
    importId: string;
}

type Delegate = {
    count: (args: { where: Record<string, unknown> }) => Promise<number>;
    findMany: (args: { where?: Record<string, unknown>; select: Record<string, boolean> }) => Promise<Array<{ tenantId: string }>>;
    updateMany: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
    deleteMany: (args: { where: Record<string, unknown> }) => Promise<{ count: number }>;
    create: (args: { data: Record<string, unknown> }) => Promise<unknown>;
};

const TABLES: ReadonlyArray<{
    model: string;
    delegate: string;
    /** Null: `app_user` holds no UPDATE. */
    update: Record<string, unknown> | null;
    deletable: boolean;
    insert: (s: Side) => Record<string, unknown>;
}> = [
    {
        model: 'ImportSource',
        delegate: 'importSource',
        update: { label: 'renamed' },
        deletable: false,
        insert: (s) => ({ tenantId: s.tenantId, kind: 'JIRA', sourceHost: 'planted.atlassian.net', sourceWorkspaceId: `planted-${s.tenantId}`, label: 'planted', credentialEncrypted: CIPHER }),
    },
    {
        model: 'WorkImport',
        delegate: 'workImport',
        update: { stagedCount: 3 },
        deletable: false,
        insert: (s) => ({ tenantId: s.tenantId, sourceKind: 'CSV', sourceWorkspaceId: 'planted', scopeEncrypted: CIPHER, startedByUserId: s.userId, actingUserId: s.userId }),
    },
    {
        model: 'ImportStagedEntity',
        delegate: 'importStagedEntity',
        update: { outcomeCode: 'TITLE_MISSING' },
        deletable: true,
        insert: (s) => ({ tenantId: s.tenantId, workImportId: s.importId, ordinal: 7, entityKind: 'WORK_ITEM', sourceEntityId: 'planted', payloadEncrypted: CIPHER, contentHash: HASH }),
    },
    {
        model: 'ImportedEntity',
        delegate: 'importedEntity',
        update: { importedVersion: 9 },
        deletable: false,
        insert: (s) => ({
            tenantId: s.tenantId,
            sourceKind: 'CSV',
            sourceWorkspaceId: 'planted',
            entityKind: 'WORK_ITEM',
            sourceEntityId: `planted-${s.tenantId}`,
            islestoneId: s.itemId,
            firstImportId: s.importId,
            lastImportId: s.importId,
            contentHash: HASH,
        }),
    },
    {
        model: 'ImportedChange',
        delegate: 'importedChange',
        update: null,
        deletable: false,
        insert: (s) => ({ tenantId: s.tenantId, workItemId: s.itemId, workImportId: s.importId, occurredAt: new Date(), ordinal: 9, changeEncrypted: CIPHER }),
    },
    {
        model: 'ImportPersonMatch',
        delegate: 'importPersonMatch',
        update: { decidedByUserId: 'someone' },
        deletable: true,
        insert: (s) => ({ tenantId: s.tenantId, workImportId: s.importId, sourceUserId: 'planted', displayNameEncrypted: CIPHER, basis: 'NOBODY' }),
    },
];

describeFn('import tables — two-tenant isolation as app_user', () => {
    let prisma: PrismaClient;
    const sides: { a?: Side; b?: Side } = {};
    let ctxB: RequestContext;

    async function seedSide(tag: string, prefix: string): Promise<Side> {
        const tenant = await prisma.tenant.create({ data: { name: tag, slug: `${tag}-${SUFFIX}` } });
        const user = await prisma.user.create({ data: { email: `${tag}-${SUFFIX}@example.com` } });
        await prisma.tenantMembership.create({ data: { tenantId: tenant.id, userId: user.id, role: 'OWNER' } });
        const world = await seedWorkWorld(prisma, tenant.id, { keyPrefix: prefix });
        const item = await seedWorkItem(prisma, tenant.id, world, { title: `${tag} item`, createdByUserId: user.id, sortKey: 'V' });
        const source = await prisma.importSource.create({
            data: { tenantId: tenant.id, kind: 'JIRA', sourceHost: `${tag}.atlassian.net`, sourceWorkspaceId: `${tag}-cloud`, label: `${tag} Jira`, credentialEncrypted: CIPHER, connectedByUserId: user.id },
        });
        const imp = await prisma.workImport.create({
            data: { tenantId: tenant.id, sourceKind: 'CSV', sourceWorkspaceId: HASH, scopeEncrypted: CIPHER, startedByUserId: user.id, actingUserId: user.id },
        });
        await prisma.importStagedEntity.create({
            data: { tenantId: tenant.id, workImportId: imp.id, ordinal: 0, entityKind: 'WORK_ITEM', sourceEntityId: 'line:2', payloadEncrypted: CIPHER, contentHash: HASH },
        });
        await prisma.importedEntity.create({
            data: { tenantId: tenant.id, sourceKind: 'CSV', sourceWorkspaceId: HASH, entityKind: 'WORK_ITEM', sourceEntityId: 'line:2', islestoneId: item.id, firstImportId: imp.id, lastImportId: imp.id, contentHash: HASH },
        });
        await prisma.importedChange.create({ data: { tenantId: tenant.id, workItemId: item.id, workImportId: imp.id, occurredAt: new Date(), ordinal: 0, changeEncrypted: CIPHER } });
        await prisma.importPersonMatch.create({ data: { tenantId: tenant.id, workImportId: imp.id, sourceUserId: 'ana', displayNameEncrypted: CIPHER, basis: 'NOBODY' } });
        return { tenantId: tenant.id, userId: user.id, world, itemId: item.id, sourceId: source.id, importId: imp.id };
    }

    const delegateOf = (db: unknown, name: string) => (db as Record<string, Delegate>)[name]!;

    const snapshotA = async () =>
        Promise.all(TABLES.map((t) => delegateOf(prisma, t.delegate).findMany({ where: { tenantId: sides.a!.tenantId }, select: { tenantId: true } })));

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        sides.a = await seedSide('a', 'AAA');
        sides.b = await seedSide('b', 'BBB');
        ctxB = makeRequestContext('OWNER', { tenantId: sides.b.tenantId, userId: sides.b.userId, requestId: 'req-import-iso' });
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

        it(t.update ? 'updateMany over A changes nothing' : 'an update is refused by privilege', async () => {
            if (t.update) {
                const updated = await runInTenantContext(ctxB, (db) => delegateOf(db, t.delegate).updateMany({ where: { tenantId: sides.a!.tenantId }, data: t.update! }));
                expect(updated.count).toBe(0);
            } else {
                await expect(
                    runInTenantContext(ctxB, (db) => delegateOf(db, t.delegate).updateMany({ where: { tenantId: sides.b!.tenantId }, data: { ordinal: 5 } })),
                ).rejects.toThrow(/permission denied/i);
            }
        });

        it(t.deletable ? 'deleteMany over A removes nothing' : 'a delete is refused by privilege', async () => {
            if (t.deletable) {
                const deleted = await runInTenantContext(ctxB, (db) => delegateOf(db, t.delegate).deleteMany({ where: { tenantId: sides.a!.tenantId } }));
                expect(deleted.count).toBe(0);
            } else {
                await expect(
                    runInTenantContext(ctxB, (db) => delegateOf(db, t.delegate).deleteMany({ where: { tenantId: sides.b!.tenantId } })),
                ).rejects.toThrow(/permission denied/i);
            }
        });

        it('an insert carrying A id is refused', async () => {
            await expect(runInTenantContext(ctxB, (db) => delegateOf(db, t.delegate).create({ data: t.insert(sides.a!) }))).rejects.toThrow();
        });
    });

    it("an imported change takes the key rotations' re-wrap of its ciphertext alone, as app_user (its write-once trigger)", async () => {
        const b = sides.b!;
        const [row] = await prisma.importedChange.findMany({ where: { tenantId: b.tenantId }, select: { id: true }, take: 1 });
        // The sweeps' own statement shape: conditional on the ciphertext read.
        const rewrapped = await runInTenantContext(ctxB, (db) =>
            db.$executeRawUnsafe('UPDATE "ImportedChange" SET "changeEncrypted" = $1 WHERE "id" = $2 AND "changeEncrypted" = $3', 'v2:rewrapped', row!.id, CIPHER),
        );
        expect(rewrapped).toBe(1);
        // Anything but one ciphertext for another is refused, for app_user and for the owner alike.
        await expect(runInTenantContext(ctxB, (db) => db.$executeRawUnsafe('UPDATE "ImportedChange" SET "changeEncrypted" = $1 WHERE "id" = $2', 'plain text', row!.id))).rejects.toThrow(
            /never changed/,
        );
        await expect(prisma.$executeRawUnsafe('UPDATE "ImportedChange" SET "ordinal" = 77 WHERE "id" = $1', row!.id)).rejects.toThrow(/never changed/);
        await expect(prisma.$executeRawUnsafe('DELETE FROM "ImportedChange" WHERE "id" = $1', row!.id)).rejects.toThrow(/never deleted/);
        await prisma.$executeRawUnsafe('UPDATE "ImportedChange" SET "changeEncrypted" = $1 WHERE "id" = $2', CIPHER, row!.id);
    });

    it("B's rows cannot point at A's: the composite FKs refuse A's import, source or item (raw client, RLS bypassed)", async () => {
        const a = sides.a!;
        const b = sides.b!;
        await expect(
            prisma.workImport.create({ data: { tenantId: b.tenantId, importSourceId: a.sourceId, sourceKind: 'JIRA', sourceWorkspaceId: 'x', scopeEncrypted: CIPHER, startedByUserId: b.userId, actingUserId: b.userId } }),
        ).rejects.toThrow();
        await expect(
            prisma.importStagedEntity.create({ data: { tenantId: b.tenantId, workImportId: a.importId, ordinal: 3, entityKind: 'WORK_ITEM', sourceEntityId: 'x', payloadEncrypted: CIPHER, contentHash: HASH } }),
        ).rejects.toThrow();
        await expect(
            prisma.importedChange.create({ data: { tenantId: b.tenantId, workItemId: a.itemId, workImportId: b.importId, occurredAt: new Date(), ordinal: 3, changeEncrypted: CIPHER } }),
        ).rejects.toThrow();
        await expect(
            prisma.importPersonMatch.create({ data: { tenantId: b.tenantId, workImportId: a.importId, sourceUserId: 'x', displayNameEncrypted: CIPHER, basis: 'NOBODY' } }),
        ).rejects.toThrow();
    });
});
