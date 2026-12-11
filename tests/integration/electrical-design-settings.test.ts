/**
 * The workspace's "Electrical design" setting and the canvas kind (sub-phase
 * 4.6a; owner decisions 401 and 411; `docs/electrical.md`, "The setting";
 * ISOLATION_TESTED: TenantElectricalDesignSettings).
 *
 *   - no row reads off at version 0; an admin turns it on and off under the
 *     version read, a stale version is 409 `VERSION_CONFLICT`, each change
 *     one `ELECTRICAL_DESIGN_SETTINGS_CHANGED` entry; a member is refused;
 *   - an electrical design canvas is made only while it is on (409
 *     `ELECTRICAL_DESIGN_OFF`), a canvas with no kind named is a whiteboard,
 *     and a text page has none; the database defaults a canvas's kind, refuses
 *     one on a text page and refuses changing it;
 *   - workspace B, in its own context, neither reads, changes nor plants A's
 *     setting.
 */
import type { PrismaClient } from '@prisma/client';

import { getElectricalDesignSettings, electricalDesignOn, setElectricalDesignSettings } from '@/app-layer/usecases/electrical-design-settings';
import { createPage } from '@/app-layer/usecases/page';
import { verifyAuditChain } from '@/lib/audit';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `elds${Date.now().toString(36)}`;

describeFn('electrical design: the setting and the canvas kind (4.6a)', () => {
    let prisma: PrismaClient;

    async function workspace(slug: string) {
        const tenantId = (await createTenantWithDek({ name: slug, slug })).id;
        const ctxOf = async (role: 'OWNER' | 'MEMBER', name: string) => {
            const u = await prisma.user.create({ data: { email: `${name}-${slug}@example.test`, name } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            return makeRequestContext(role, { tenantId, tenantSlug: slug, userId: u.id, requestId: `${slug}-${name}` });
        };
        return { tenantId, owner: await ctxOf('OWNER', 'owner'), member: await ctxOf('MEMBER', 'member') };
    }

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
    });

    afterAll(async () => {
        await resetDatabase(prisma);
    });

    it('reads off with no row; an admin turns it on and off under the version read, each change audited; a member is refused', async () => {
        const { tenantId, owner, member } = await workspace(`${TAG}a`);
        expect(await getElectricalDesignSettings(owner)).toEqual({ enabled: false, version: 0 });
        expect(await electricalDesignOn(member)).toBe(false);

        await expect(setElectricalDesignSettings(member, { enabled: true })).rejects.toMatchObject({ status: 403 });
        await expect(setElectricalDesignSettings(owner, { enabled: true }, 3)).rejects.toMatchObject({ details: { reason: 'VERSION_CONFLICT' } });

        expect(await setElectricalDesignSettings(owner, { enabled: true }, 0)).toEqual({ enabled: true, version: 1 });
        expect(await electricalDesignOn(member)).toBe(true);
        await expect(setElectricalDesignSettings(owner, { enabled: false }, 0)).rejects.toMatchObject({ details: { reason: 'VERSION_CONFLICT', current: { enabled: true, version: 1 } } });
        expect(await setElectricalDesignSettings(owner, { enabled: false }, 1)).toEqual({ enabled: false, version: 2 });
        expect(await setElectricalDesignSettings(owner, { enabled: true })).toEqual({ enabled: true, version: 3 });

        const entries = await prisma.auditLog.findMany({ where: { tenantId, action: 'ELECTRICAL_DESIGN_SETTINGS_CHANGED' }, orderBy: { createdAt: 'asc' } });
        expect(entries.map((e) => (e.detailsJson as { after: { enabled: boolean } }).after.enabled)).toEqual([true, false, true]);
        expect(entries.every((e) => e.userId === owner.userId)).toBe(true);
        expect((await verifyAuditChain(tenantId)).valid).toBe(true);
    });

    it('two first saves at once make one row, the second a conflict or a second version', async () => {
        const { tenantId, owner } = await workspace(`${TAG}c`);
        const results = await Promise.allSettled([setElectricalDesignSettings(owner, { enabled: true }, 0), setElectricalDesignSettings(owner, { enabled: true }, 0)]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
        expect(refused.reason).toMatchObject({ details: { reason: 'VERSION_CONFLICT' } });
        expect(await prisma.tenantElectricalDesignSettings.count({ where: { tenantId } })).toBe(1);
    });

    it('makes an electrical design canvas only while the setting is on; a canvas with no kind is a whiteboard, a text page has none', async () => {
        const { tenantId, owner, member } = await workspace(`${TAG}k`);
        await expect(createPage(member, { projectId: null, title: 'SLD', kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' })).rejects.toMatchObject({
            status: 409,
            details: { reason: 'ELECTRICAL_DESIGN_OFF' },
        });
        expect(await prisma.page.count({ where: { tenantId } })).toBe(0);
        const board = await createPage(member, { projectId: null, title: 'Board', kind: 'CANVAS' });
        expect(board.canvasKind).toBe('WHITEBOARD');
        const text = await createPage(member, { projectId: null, title: 'Text' });
        expect(text.canvasKind).toBeNull();

        await setElectricalDesignSettings(owner, { enabled: true });
        const sld = await createPage(member, { projectId: null, title: 'SLD', kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' });
        expect(sld.canvasKind).toBe('ELECTRICAL_DESIGN');
        const created = await prisma.auditLog.findFirstOrThrow({ where: { tenantId, action: 'PAGE_CREATED', entityId: sld.id } });
        expect(JSON.stringify(created.metadataJson)).toContain('ELECTRICAL_DESIGN');

        // The database: a kind only on a canvas, a canvas's defaulted, never changed.
        await expect(prisma.page.update({ where: { id: text.id }, data: { canvasKind: 'WHITEBOARD' } })).rejects.toThrow();
        await expect(prisma.page.update({ where: { id: sld.id }, data: { canvasKind: 'WHITEBOARD' } })).rejects.toThrow(/PAGE_CANVAS_KIND_IMMUTABLE/);
        await expect(prisma.page.update({ where: { id: board.id }, data: { canvasKind: null } })).rejects.toThrow();
        const raw = await prisma.page.create({ data: { tenantId, title: 'Raw', kind: 'CANVAS', sortKey: 'z', createdByUserId: owner.userId } });
        expect(raw.canvasKind).toBe('WHITEBOARD');
        expect((await prisma.page.findUniqueOrThrow({ where: { id: sld.id } })).canvasKind).toBe('ELECTRICAL_DESIGN');
    });

    it('an outsider workspace neither reads, changes nor plants TenantElectricalDesignSettings rows', async () => {
        const a = await workspace(`${TAG}i`);
        await setElectricalDesignSettings(a.owner, { enabled: true });
        const b = await workspace(`${TAG}o`);

        expect(await getElectricalDesignSettings(b.owner)).toEqual({ enabled: false, version: 0 });
        await runInTenantContext(b.owner, async (db) => {
            expect(await db.tenantElectricalDesignSettings.count({ where: { tenantId: a.tenantId } })).toBe(0);
            expect(await db.tenantElectricalDesignSettings.findUnique({ where: { tenantId: a.tenantId } })).toBeNull();
            expect((await db.tenantElectricalDesignSettings.updateMany({ where: { tenantId: a.tenantId }, data: { enabled: false } })).count).toBe(0);
        });
        await expect(runInTenantContext(b.owner, (db) => db.tenantElectricalDesignSettings.create({ data: { tenantId: a.tenantId, enabled: false } }))).rejects.toThrow();
        // B's own change writes B's row alone.
        await setElectricalDesignSettings(b.owner, { enabled: true });
        await setElectricalDesignSettings(b.owner, { enabled: false });
        expect((await prisma.tenantElectricalDesignSettings.findUniqueOrThrow({ where: { tenantId: a.tenantId } })).enabled).toBe(true);
        expect((await prisma.tenantElectricalDesignSettings.findUniqueOrThrow({ where: { tenantId: a.tenantId } })).version).toBe(1);
    });
});
