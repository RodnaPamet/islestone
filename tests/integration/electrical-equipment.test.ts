/**
 * The workspace's equipment library (sub-phase 4.6b; owner decision 413;
 * `docs/electrical.md`, "The equipment library"; ISOLATION_TESTED:
 * ElectricalEquipment).
 *
 *   - an admin adds, changes (on the version read) and deletes an entry, each
 *     audited with its id and kind, never its names, values or remark; a
 *     member reads it and is refused every write; a viewer reads it; names
 *     are unique in their kind without regard to case (decision 568), values
 *     held to the spec's bounds, text sanitised;
 *   - a remark (decision 567) is sanitised, stored encrypted, read back by the
 *     entry's read alone and never audited;
 *   - a CSV import is all or nothing, names each refusal by line and column,
 *     replaces an entry it names (without regard to case) and adds the rest,
 *     under the library's cap, with its optional remark column;
 *   - the database holds the kind, the names' lengths, the values' shape, the
 *     remark's ciphertext and the names' case-folded uniqueness;
 *   - workspace B, in its own context, neither reads, changes, deletes nor
 *     plants A's entries, nor reads A's remark.
 */
import type { PrismaClient } from '@prisma/client';

import {
    createEquipment,
    deleteEquipment,
    getEquipment,
    importEquipment,
    listEquipment,
    updateEquipment,
} from '@/app-layer/usecases/electrical-equipment';
import { verifyAuditChain } from '@/lib/audit';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { EQUIPMENT_LIBRARY_MAX, EQUIPMENT_REMARK_MAX } from '@/lib/electrical/equipment';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `eleq${Date.now().toString(36)}`;

describeFn('electrical design: the equipment library (4.6b)', () => {
    let prisma: PrismaClient;

    async function workspace(slug: string) {
        const tenantId = (await createTenantWithDek({ name: slug, slug })).id;
        const ctxOf = async (role: 'OWNER' | 'MEMBER' | 'VIEWER', name: string) => {
            const u = await prisma.user.create({ data: { email: `${name}-${slug}@example.test`, name } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            return makeRequestContext(role, { tenantId, tenantSlug: slug, userId: u.id, requestId: `${slug}-${name}` });
        };
        return { tenantId, owner: await ctxOf('OWNER', 'owner'), member: await ctxOf('MEMBER', 'member'), viewer: await ctxOf('VIEWER', 'viewer') };
    }

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
    });

    afterAll(async () => {
        await resetDatabase(prisma);
    });

    it('an admin adds, changes on the version read and deletes an entry, each audited without its values; members and viewers read it and change nothing', async () => {
        const { tenantId, owner, member, viewer } = await workspace(`${TAG}a`);
        const pvModule = await createEquipment(owner, {
            kind: 'pv-module',
            manufacturer: 'Example <b>Solar</b>',
            model: 'ES-440',
            values: { pmaxWp: 440, vocV: 49.5, iscA: 11.2 },
        });
        expect(pvModule).toMatchObject({ kind: 'pv-module', manufacturer: 'Example Solar', model: 'ES-440', version: 1, values: { pmaxWp: 440, vocV: 49.5, iscA: 11.2 } });
        await createEquipment(owner, { kind: 'inverter', manufacturer: 'Acme', model: 'INV-5', values: { ratedAcPowerKw: 5, mpptInputs: 2, certificates: 'EN 50549-1 <script>x</script>' } });

        // Reads: a member and a viewer (pages.view), the list without values, by kind and names, a kind filter.
        const listed = await listEquipment(viewer);
        expect(listed.entries.map((e) => [e.kind, e.manufacturer, e.model])).toEqual([
            ['inverter', 'Acme', 'INV-5'],
            ['pv-module', 'Example Solar', 'ES-440'],
        ]);
        expect(listed.entries[0]).not.toHaveProperty('values');
        expect((await listEquipment(member, ['pv-module'])).entries.map((e) => e.id)).toEqual([pvModule.id]);
        const inverter = (await listEquipment(member, ['inverter'])).entries[0]!;
        expect((await getEquipment(member, inverter.id)).values).toEqual({ ratedAcPowerKw: 5, mpptInputs: 2, certificates: 'EN 50549-1' });

        // A member writes nothing.
        await expect(createEquipment(member, { kind: 'battery', manufacturer: 'A', model: 'B', values: {} })).rejects.toMatchObject({ status: 403 });
        await expect(updateEquipment(member, pvModule.id, { manufacturer: 'X', model: 'Y', values: {} }, 1)).rejects.toMatchObject({ status: 403 });
        await expect(deleteEquipment(member, pvModule.id)).rejects.toMatchObject({ status: 403 });
        await expect(importEquipment(member, { kind: 'battery', csv: 'manufacturer,model\nA,B' })).rejects.toMatchObject({ status: 403 });

        // Names unique in their kind; values within their bounds, of the kind's own fields.
        await expect(createEquipment(owner, { kind: 'pv-module', manufacturer: 'Example Solar', model: 'ES-440', values: {} })).rejects.toMatchObject({
            status: 409,
            details: { reason: 'EQUIPMENT_EXISTS' },
        });
        await createEquipment(owner, { kind: 'inverter', manufacturer: 'Example Solar', model: 'ES-440', values: {} });
        await expect(updateEquipment(owner, pvModule.id, { manufacturer: 'Example Solar', model: 'ES-440', values: { pmaxWp: 99_999 } }, 1)).rejects.toMatchObject({
            status: 400,
            details: { reason: 'EQUIPMENT_VALUE', field: 'pmaxWp' },
        });
        await expect(updateEquipment(owner, pvModule.id, { manufacturer: 'Example Solar', model: 'ES-440', values: { ratedAcPowerKw: 5 } }, 1)).rejects.toMatchObject({ status: 400 });

        // A change names the version read.
        await expect(updateEquipment(owner, pvModule.id, { manufacturer: 'Example Solar', model: 'ES-440', values: {} }, undefined)).rejects.toMatchObject({ status: 428 });
        await expect(updateEquipment(owner, pvModule.id, { manufacturer: 'Example Solar', model: 'ES-440', values: {} }, 7)).rejects.toMatchObject({
            status: 409,
            details: { reason: 'VERSION_CONFLICT', current: { version: 1 } },
        });
        const changed = await updateEquipment(owner, pvModule.id, { manufacturer: 'Example Solar', model: 'ES-440', values: { pmaxWp: 445, vocV: 49.5 } }, 1);
        expect(changed).toMatchObject({ version: 2, values: { pmaxWp: 445, vocV: 49.5 } });
        expect(changed.values).not.toHaveProperty('iscA');
        // The same content writes nothing.
        expect((await updateEquipment(owner, pvModule.id, { manufacturer: 'Example Solar', model: 'ES-440', values: { pmaxWp: 445, vocV: 49.5 } }, 2)).version).toBe(2);

        await deleteEquipment(owner, pvModule.id);
        await expect(getEquipment(member, pvModule.id)).rejects.toMatchObject({ status: 404, details: { reason: 'EQUIPMENT_NOT_FOUND' } });
        await expect(deleteEquipment(owner, pvModule.id)).rejects.toMatchObject({ status: 404 });

        const entries = await prisma.auditLog.findMany({ where: { tenantId, action: { startsWith: 'ELECTRICAL_EQUIPMENT_' } }, orderBy: { createdAt: 'asc' } });
        expect(entries.map((e) => e.action)).toEqual([
            'ELECTRICAL_EQUIPMENT_CREATED',
            'ELECTRICAL_EQUIPMENT_CREATED',
            'ELECTRICAL_EQUIPMENT_CREATED',
            'ELECTRICAL_EQUIPMENT_UPDATED',
            'ELECTRICAL_EQUIPMENT_DELETED',
        ]);
        expect((entries[3]!.detailsJson as { changedFields: string[] }).changedFields).toEqual(['pmaxWp', 'iscA']);
        // Ids and the kind only: never a name or a value.
        expect(JSON.stringify(entries.map((e) => [e.details, e.detailsJson]))).not.toMatch(/445|49\.5|11\.2|Example|Solar|ES-440|Acme|INV-5/);
        expect(entries[0]!.detailsJson).toMatchObject({ after: { kind: 'pv-module' } });
        expect((await verifyAuditChain(tenantId)).valid).toBe(true);
    });

    it('keeps a remark encrypted and sanitised, read back with the entry alone and never audited; names are unique in their kind without regard to case', async () => {
        const { tenantId, owner, viewer } = await workspace(`${TAG}r`);
        const entry = await createEquipment(owner, {
            kind: 'battery',
            manufacturer: 'Acme',
            model: 'B-10',
            values: { usableEnergyKwh: 10 },
            remark: 'Order through <script>x</script>Ivan Petrov, depot 3',
        });
        expect(entry.remark).toBe('Order through Ivan Petrov, depot 3');
        expect((await getEquipment(viewer, entry.id)).remark).toBe('Order through Ivan Petrov, depot 3');
        expect((await listEquipment(viewer)).entries[0]).not.toHaveProperty('remark');
        // At rest: ciphertext under the workspace's key, never the words.
        const [stored] = await prisma.$queryRaw<Array<{ remark: string }>>`SELECT "remark" FROM "ElectricalEquipment" WHERE "id" = ${entry.id}`;
        expect(stored!.remark).toMatch(/^v2:/);
        expect(stored!.remark).not.toMatch(/Ivan|depot/);

        // A change that names no remark keeps it; one naming null clears it; too long is refused.
        const kept = await updateEquipment(owner, entry.id, { manufacturer: 'Acme', model: 'B-10', values: { usableEnergyKwh: 9.5 } }, 1);
        expect(kept.remark).toBe('Order through Ivan Petrov, depot 3');
        const changed = await updateEquipment(owner, entry.id, { manufacturer: 'Acme', model: 'B-10', values: { usableEnergyKwh: 9.5 }, remark: 'Second supplier' }, 2);
        expect(changed).toMatchObject({ version: 3, remark: 'Second supplier' });
        await expect(
            updateEquipment(owner, entry.id, { manufacturer: 'Acme', model: 'B-10', values: {}, remark: 'x'.repeat(EQUIPMENT_REMARK_MAX + 1) }, 3),
        ).rejects.toMatchObject({ status: 400, details: { reason: 'EQUIPMENT_REMARK' } });
        const cleared = await updateEquipment(owner, entry.id, { manufacturer: 'Acme', model: 'B-10', values: { usableEnergyKwh: 9.5 }, remark: null }, 3);
        expect(cleared).toMatchObject({ version: 4, remark: null });

        // Names: an exact match and one differing only by case are each a 409, its own reason naming the entry met.
        await expect(createEquipment(owner, { kind: 'battery', manufacturer: 'Acme', model: 'B-10', values: {} })).rejects.toMatchObject({
            status: 409,
            details: { reason: 'EQUIPMENT_EXISTS' },
        });
        await expect(createEquipment(owner, { kind: 'battery', manufacturer: 'ACME', model: 'b-10', values: {} })).rejects.toMatchObject({
            status: 409,
            details: { reason: 'EQUIPMENT_EXISTS_IGNORING_CASE', existing: { id: entry.id, manufacturer: 'Acme', model: 'B-10' } },
        });
        // Another kind may hold the same names; an entry may change the case of its own names.
        await createEquipment(owner, { kind: 'inverter', manufacturer: 'acme', model: 'b-10', values: {} });
        const other = await createEquipment(owner, { kind: 'battery', manufacturer: 'Acme', model: 'B-20', values: {} });
        await expect(updateEquipment(owner, other.id, { manufacturer: 'acme', model: 'B-10', values: {} }, 1)).rejects.toMatchObject({
            status: 409,
            details: { reason: 'EQUIPMENT_EXISTS_IGNORING_CASE' },
        });
        expect(await updateEquipment(owner, entry.id, { manufacturer: 'ACME', model: 'B-10', values: { usableEnergyKwh: 9.5 } }, 4)).toMatchObject({ manufacturer: 'ACME', version: 5 });

        // Never audited: no remark, no name, and a change of the remark named by its field alone.
        const entries = await prisma.auditLog.findMany({ where: { tenantId, action: { startsWith: 'ELECTRICAL_EQUIPMENT_' } }, orderBy: { createdAt: 'asc' } });
        expect(JSON.stringify(entries.map((e) => [e.details, e.detailsJson]))).not.toMatch(/Ivan|depot|Second supplier|Acme|ACME|B-10/);
        expect(entries.map((e) => (e.detailsJson as { changedFields?: string[] }).changedFields).filter(Boolean)).toEqual([
            ['usableEnergyKwh'],
            ['remark'],
            ['remark'],
            ['manufacturer'],
        ]);
    });

    it('imports a CSV all or nothing: every refusal named, a named entry replaced, the rest added, under the cap', async () => {
        const { tenantId, owner } = await workspace(`${TAG}m`);
        const existing = await createEquipment(owner, { kind: 'pv-module', manufacturer: 'Acme', model: 'A1', values: { pmaxWp: 400, iscA: 10 } });

        await expect(importEquipment(owner, { kind: 'pv-module', csv: 'manufacturer,model,pmaxWp\nAcme,A2,9999\nAcme,A3,abc' })).rejects.toMatchObject({
            status: 400,
            details: {
                reason: 'EQUIPMENT_CSV_INVALID',
                problems: [
                    { line: 2, column: 'pmaxWp', problem: 'range' },
                    { line: 3, column: 'pmaxWp', problem: 'number' },
                ],
            },
        });
        // A name that is nothing once sanitised is refused, and nothing is written.
        await expect(importEquipment(owner, { kind: 'pv-module', csv: 'manufacturer,model\nAcme,A9\n<b></b>,A8' })).rejects.toMatchObject({
            details: { reason: 'EQUIPMENT_CSV_INVALID', problems: [{ line: 3, column: 'manufacturer', problem: 'required' }] },
        });
        expect(await prisma.electricalEquipment.count({ where: { tenantId } })).toBe(1);

        expect(await importEquipment(owner, { kind: 'pv-module', csv: 'manufacturer;model;pmaxWp;vocV\nAcme;A1;410;48,9\nAcme;A2;420;\nOther;B1;;50' })).toEqual({ created: 2, updated: 1 });
        const replaced = await getEquipment(owner, existing.id);
        expect(replaced).toMatchObject({ version: 2, values: { pmaxWp: 410, vocV: 48.9 } });
        expect(replaced.values).not.toHaveProperty('iscA');
        expect((await listEquipment(owner, ['pv-module'])).entries.map((e) => `${e.manufacturer} ${e.model}`)).toEqual(['Acme A1', 'Acme A2', 'Other B1']);
        const imported = await prisma.auditLog.findFirstOrThrow({ where: { tenantId, action: 'ELECTRICAL_EQUIPMENT_IMPORTED' } });
        expect(imported.detailsJson).toMatchObject({ category: 'custom', kind: 'pv-module', created: 2, updated: 1 });

        // Without regard to case: a row naming an entry in other capitals replaces it in place, with the file's spelling;
        // a remark column writes each row's remark (an empty cell clears it), a file without one keeps them.
        await expect(importEquipment(owner, { kind: 'pv-module', csv: 'manufacturer,model\nAcme,C1\nACME,c1' })).rejects.toMatchObject({
            details: { reason: 'EQUIPMENT_CSV_INVALID', problems: [{ line: 3, problem: 'duplicateRow' }] },
        });
        expect(await importEquipment(owner, { kind: 'pv-module', csv: 'manufacturer,model,pmaxWp,remark\nACME,a1,415,Spare stock <i>only</i>\nAcme,A2,420,' })).toEqual({
            created: 0,
            updated: 2,
        });
        expect(await getEquipment(owner, existing.id)).toMatchObject({ manufacturer: 'ACME', model: 'a1', version: 3, values: { pmaxWp: 415 }, remark: 'Spare stock only' });
        expect(await importEquipment(owner, { kind: 'pv-module', csv: 'manufacturer,model,pmaxWp\nacme,A1,416' })).toEqual({ created: 0, updated: 1 });
        expect(await getEquipment(owner, existing.id)).toMatchObject({ manufacturer: 'acme', model: 'A1', values: { pmaxWp: 416 }, remark: 'Spare stock only' });
        expect(await prisma.electricalEquipment.count({ where: { tenantId } })).toBe(3);
        const lastImport = await prisma.auditLog.findMany({ where: { tenantId, action: 'ELECTRICAL_EQUIPMENT_IMPORTED' } });
        expect(JSON.stringify(lastImport.map((e) => [e.details, e.detailsJson]))).not.toMatch(/Spare|Acme|ACME|acme/);

        // The cap: a library one short of full takes one more entry and no import that would pass it.
        await prisma.electricalEquipment.createMany({
            data: Array.from({ length: EQUIPMENT_LIBRARY_MAX - 4 }, (_, i) => ({ tenantId, kind: 'battery', manufacturer: 'Bulk', model: `M${i}`, valuesJson: {} })),
        });
        await expect(importEquipment(owner, { kind: 'meter', csv: 'manufacturer,model\nM,1\nM,2' })).rejects.toMatchObject({ status: 409, details: { reason: 'EQUIPMENT_LIBRARY_FULL' } });
        await createEquipment(owner, { kind: 'meter', manufacturer: 'M', model: '1', values: {} });
        await expect(createEquipment(owner, { kind: 'meter', manufacturer: 'M', model: '2', values: {} })).rejects.toMatchObject({ status: 409, details: { reason: 'EQUIPMENT_LIBRARY_FULL' } });
        // A replacement adds nothing, so it passes at the cap.
        expect(await importEquipment(owner, { kind: 'meter', csv: 'manufacturer,model,acSystem\nM,1,AC3' })).toEqual({ created: 0, updated: 1 });
        expect((await listEquipment(owner)).entries).toHaveLength(EQUIPMENT_LIBRARY_MAX);
    });

    it('holds the kind, the names and the values to their shape in the database', async () => {
        const { tenantId } = await workspace(`${TAG}d`);
        const row = (over: Record<string, unknown>) => ({ tenantId, kind: 'inverter', manufacturer: 'A', model: 'B', valuesJson: {}, ...over });
        await expect(prisma.electricalEquipment.create({ data: row({ kind: 'fuse' }) as never })).rejects.toThrow(/ElectricalEquipment_kind_known/);
        await expect(prisma.electricalEquipment.create({ data: row({ manufacturer: '' }) as never })).rejects.toThrow(/ElectricalEquipment_names_length/);
        await expect(prisma.electricalEquipment.create({ data: row({ model: 'x'.repeat(121) }) as never })).rejects.toThrow(/ElectricalEquipment_names_length/);
        await expect(prisma.electricalEquipment.create({ data: row({ valuesJson: [1] }) as never })).rejects.toThrow(/ElectricalEquipment_values_object/);
        // A remark is stored only as a ciphertext (the manifest's extension writes it; a plaintext writer is refused).
        await expect(prisma.electricalEquipment.create({ data: row({ remark: 'plain words' }) as never })).rejects.toThrow(/ElectricalEquipment_remark_ciphertext/);
        await prisma.electricalEquipment.create({ data: row({}) as never });
        await expect(prisma.electricalEquipment.create({ data: row({}) as never })).rejects.toThrow();
        // The names are unique per kind without regard to case, whoever writes them.
        await expect(prisma.electricalEquipment.create({ data: row({ manufacturer: 'a', model: 'b' }) as never })).rejects.toThrow(/ElectricalEquipment_names_unique|Unique constraint/);
        await prisma.electricalEquipment.create({ data: row({ kind: 'battery', manufacturer: 'a', model: 'b' }) as never });
        const indexes = await prisma.$queryRaw<Array<{ indexdef: string }>>`SELECT indexdef FROM pg_indexes WHERE indexname = 'ElectricalEquipment_names_unique'`;
        expect(indexes[0]!.indexdef).toMatch(/UNIQUE INDEX .* \("tenantId", kind, lower\(manufacturer\), lower\(model\)\)/);
    });

    it('an outsider workspace neither reads, changes, deletes nor plants ElectricalEquipment rows', async () => {
        const a = await workspace(`${TAG}i`);
        const entry = await createEquipment(a.owner, { kind: 'battery', manufacturer: 'Acme', model: 'B5', values: { usableEnergyKwh: 4.8 }, remark: 'Supplier A only' });
        const b = await workspace(`${TAG}o`);

        expect((await listEquipment(b.owner)).entries).toEqual([]);
        // A's remark is read by A alone: B's read is a 404, and A's ciphertext is under A's key.
        expect((await getEquipment(a.owner, entry.id)).remark).toBe('Supplier A only');
        await expect(getEquipment(b.owner, entry.id)).rejects.toMatchObject({ status: 404 });
        await expect(updateEquipment(b.owner, entry.id, { manufacturer: 'X', model: 'Y', values: {} }, 1)).rejects.toMatchObject({ status: 404 });
        await expect(deleteEquipment(b.owner, entry.id)).rejects.toMatchObject({ status: 404 });
        await runInTenantContext(b.owner, async (db) => {
            expect(await db.electricalEquipment.count({ where: { tenantId: a.tenantId } })).toBe(0);
            expect(await db.electricalEquipment.findFirst({ where: { id: entry.id } })).toBeNull();
            expect((await db.electricalEquipment.updateMany({ where: { id: entry.id }, data: { model: 'Z' } })).count).toBe(0);
            expect((await db.electricalEquipment.deleteMany({ where: { id: entry.id } })).count).toBe(0);
        });
        await expect(
            runInTenantContext(b.owner, (db) => db.electricalEquipment.create({ data: { tenantId: a.tenantId, kind: 'battery', manufacturer: 'P', model: 'Q', valuesJson: {} } })),
        ).rejects.toThrow();
        // B's own import writes B's rows alone, and its names do not collide with A's.
        expect(await importEquipment(b.owner, { kind: 'battery', csv: 'manufacturer,model\nAcme,B5' })).toEqual({ created: 1, updated: 0 });
        expect(await prisma.electricalEquipment.findUniqueOrThrow({ where: { id: entry.id } })).toMatchObject({ model: 'B5', version: 1, valuesJson: { usableEnergyKwh: 4.8 } });
        expect(await prisma.electricalEquipment.count({ where: { tenantId: a.tenantId } })).toBe(1);
    });
});
