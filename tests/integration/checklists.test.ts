/**
 * Checklists against a real Postgres (sub-phase 4.5a; owner decisions 466 to
 * 480; `docs/porting/maps/4.5.md`; ADR 0018):
 *
 *   - `Checklist`, `ChecklistVersion`, `ChecklistSection` and `ChecklistCheck`
 *     are tenant tables: as `app_user` in workspace B nothing of A's is read,
 *     changed or created (the two-tenant test
 *     `tests/guards/tenant-isolation-forward-lock.test.ts` names), and
 *     `app_user` deletes no row of them in its own workspace;
 *   - a version is frozen by trigger: its rows refuse every update and a
 *     direct delete, the key rotations' re-wrap of an encrypted column passes,
 *     and a version with no section, or a section with no check, is refused at
 *     commit;
 *   - a save writes a new version naming the version it was based on
 *     (428 without `If-Match`, 409 when it moved), keeps the keys it is given,
 *     refuses one the replaced version did not hold, and writes nothing when
 *     the content is the same; every write is audited and the chain verifies;
 *   - workspace checklists need `admin.manage` beside `checklists.manage`
 *     (refused and audited past the key); a project's take
 *     `checklists.manage`; an archived checklist and an archived project are
 *     read-only; names are sanitised and unique in their scope;
 *   - a suggested signer is a project checklist's, an active member who reads
 *     checklists and sees the project; a failure item's type must exist;
 *   - project templates carry a project's checklists by value and make them
 *     again, misses skipped and named.
 *
 * Written fresh for Islestone.
 */
import type { PrismaClient } from '@prisma/client';

import type { RequestContext } from '@/app-layer/types';
import {
    archiveChecklist,
    createChecklist,
    getChecklist,
    getChecklistVersion,
    listChecklists,
    listChecklistVersions,
    restoreChecklist,
    saveChecklistVersion,
} from '@/app-layer/usecases/checklist';
import { createProject, setProjectArchived } from '@/app-layer/usecases/project';
import { saveProjectAsTemplate } from '@/app-layer/usecases/project-template';
import { createRecipientList } from '@/app-layer/usecases/recipient-list';
import { createTeam } from '@/app-layer/usecases/team';
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { verifyAuditChain } from '@/lib/audit';
import type { ChecklistContentInput, ChecklistData } from '@/lib/checklists/types';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `chkl${Date.now().toString(36)}`;

function content(name: string, extra: Partial<ChecklistContentInput> = {}): ChecklistContentInput {
    return {
        name,
        description: 'Before the doors open',
        sections: [
            { title: 'Outside', checks: [{ title: 'Gate locked' }, { title: 'Lights on', guidance: 'All four floodlights' }] },
            { title: 'Inside', signOffRequired: true, checks: [{ title: 'Alarm set', evidenceRequired: true }] },
        ],
        ...extra,
    };
}

/** A checklist's current version as the editor would send it back: every key kept. */
function asInput(c: ChecklistData): ChecklistContentInput {
    return {
        name: c.current.name,
        description: c.current.description,
        recipientListId: c.recipientListId,
        sections: c.current.sections.map((s) => ({ ...s })),
    };
}

describeFn('checklists', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let otherTenantId = '';
    let owner: RequestContext;
    let member: RequestContext;
    let viewer: RequestContext;
    let outsider: RequestContext;
    let projectId = '';
    let typeId = '';

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        otherTenantId = (await createTenantWithDek({ name: `${TAG}-b`, slug: `${TAG}-b` })).id;
        const mk = async (role: 'OWNER' | 'MEMBER' | 'VIEWER', n: string) => {
            const u = await prisma.user.create({ data: { email: `${n}-${TAG}@example.test`, name: n } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            return makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-${n}` });
        };
        owner = await mk('OWNER', 'Olive');
        member = await mk('MEMBER', 'Max');
        viewer = await mk('VIEWER', 'Vic');
        const bea = await prisma.user.create({ data: { email: `bea-${TAG}@example.test`, name: 'Bea' } });
        await prisma.tenantMembership.create({ data: { tenantId: otherTenantId, userId: bea.id, role: 'OWNER' } });
        outsider = makeRequestContext('OWNER', { tenantId: otherTenantId, userId: bea.id, tenantSlug: `${TAG}-b` });
        const team = await createTeam(owner, { name: 'Site' });
        projectId = (await createProject(owner, { teamId: team.id, name: 'Depot', keyPrefix: 'DEP' })).id;
        typeId = (await listWorkItemTypes(owner))[0]!.id;
    });

    afterAll(async () => {
        await resetDatabase(prisma);
    });

    const audits = (entityId: string, action: string) => prisma.auditLog.count({ where: { tenantId, entityId, action } });

    describe('creating and reading', () => {
        it('makes version 1 with minted keys and a content hash, sanitised and audited', async () => {
            const saved = await createChecklist(owner, null, content('  <b>Opening</b>  '));
            expect(saved.versionSaved).toBe(true);
            const c = saved.checklist;
            expect(c).toMatchObject({ projectId: null, name: 'Opening', currentVersionNumber: 1, archived: false });
            expect(c.current.contentHash).toMatch(/^[0-9a-f]{64}$/);
            expect(c.current.sections.map((s) => s.title)).toEqual(['Outside', 'Inside']);
            expect(c.current.sections[0]!.checks.map((k) => k.title)).toEqual(['Gate locked', 'Lights on']);
            const keys = c.current.sections.flatMap((s) => [s.sectionKey, ...s.checks.map((k) => k.checkKey)]);
            expect(new Set(keys).size).toBe(keys.length);
            expect(await audits(c.id, 'CHECKLIST_CREATED')).toBe(1);
            // A viewer reads it; the guidance is stored encrypted.
            expect((await getChecklist(viewer, c.id)).current.sections[0]!.checks[1]!.guidance).toBe('All four floodlights');
            const raw = await prisma.checklistCheck.findFirst({ where: { tenantId, title: 'Lights on' } });
            expect(raw!.guidance).toMatch(/^v\d+:/);
        });

        it('keeps one name per scope; the same name is free in a project', async () => {
            await expect(createChecklist(owner, null, content('Opening'))).rejects.toMatchObject({ status: 409, details: { reason: 'CHECKLIST_NAME_TAKEN' } });
            await expect(createChecklist(member, projectId, content('Opening'))).resolves.toMatchObject({ checklist: { projectId, name: 'Opening' } });
        });

        it('refuses an empty checklist, an empty section and a signer on a section without sign-off', async () => {
            await expect(createChecklist(owner, null, { name: 'Nothing', sections: [] })).rejects.toMatchObject({ status: 400, details: { reason: 'CHECKLIST_EMPTY' } });
            await expect(createChecklist(owner, null, { name: 'Hollow', sections: [{ title: 'A', checks: [{ title: 'x' }] }, { title: 'B', checks: [] }] })).rejects.toMatchObject({ status: 400, details: { reason: 'SECTION_EMPTY' } });
            await expect(
                createChecklist(owner, projectId, { name: 'Signer', sections: [{ title: 'A', defaultSignerUserId: member.userId, checks: [{ title: 'x' }] }] }),
            ).rejects.toMatchObject({ status: 400, details: { reason: 'SIGNER_WITHOUT_SIGN_OFF' } });
        });

        it('takes a suggested signer only on a project checklist, and only an eligible member', async () => {
            const section = (who: string) => [{ title: 'A', signOffRequired: true, defaultSignerUserId: who, checks: [{ title: 'x' }] }];
            await expect(createChecklist(owner, null, { name: 'WS signer', sections: section(member.userId) })).rejects.toMatchObject({ status: 400, details: { reason: 'SIGNER_PROJECT_ONLY' } });
            await expect(createChecklist(owner, projectId, { name: 'Out', sections: section(outsider.userId) })).rejects.toMatchObject({ status: 400, details: { reason: 'SIGNER_NOT_ELIGIBLE' } });
            const ok = await createChecklist(owner, projectId, { name: 'Signed', sections: section(viewer.userId) });
            expect(ok.checklist.current.sections[0]!.defaultSignerUserId).toBe(viewer.userId);
        });

        it('takes a failure item type the workspace holds, and refuses one it does not', async () => {
            const withType = await createChecklist(owner, null, { name: 'Typed', sections: [{ title: 'A', checks: [{ title: 'x', failNeedsWorkItem: true, workItemTypeId: typeId }] }] });
            expect(withType.checklist.current.sections[0]!.checks[0]).toMatchObject({ failNeedsWorkItem: true, workItemTypeId: typeId });
            await expect(
                createChecklist(owner, null, { name: 'Bad type', sections: [{ title: 'A', checks: [{ title: 'x', workItemTypeId: 'nope' }] }] }),
            ).rejects.toMatchObject({ status: 400, details: { reason: 'CHECKLIST_TYPE_NOT_FOUND' } });
        });

        it('lists by scope; archived only on request', async () => {
            const all = await listChecklists(viewer);
            expect(all.some((c) => c.projectId === null)).toBe(true);
            expect(all.some((c) => c.projectId === projectId)).toBe(true);
            expect((await listChecklists(viewer, { workspaceOnly: true })).every((c) => c.projectId === null)).toBe(true);
            expect((await listChecklists(viewer, { projectId })).every((c) => c.projectId === projectId)).toBe(true);
        });
    });

    describe('who changes what', () => {
        it('a workspace checklist needs admin.manage: a Member is refused and audited, a Viewer refused', async () => {
            await expect(createChecklist(member, null, content('Member WS'))).rejects.toMatchObject({ status: 403 });
            expect(await prisma.auditLog.count({ where: { tenantId, userId: member.userId, action: 'AUTHZ_DENIED', entity: 'Checklist' } })).toBeGreaterThan(0);
            await expect(createChecklist(viewer, projectId, content('Viewer'))).rejects.toMatchObject({ status: 403 });
        });

        it("an archived project's checklists are read-only", async () => {
            const team = (await prisma.team.findFirst({ where: { tenantId } }))!;
            const p = await createProject(owner, { teamId: team.id, name: 'Shut', keyPrefix: 'SHT' });
            const c = await createChecklist(owner, p.id, content('Before shut'));
            await setProjectArchived(owner, p.id, true);
            await expect(archiveChecklist(owner, p.id, c.checklist.id)).rejects.toMatchObject({ status: 409, details: { reason: 'PROJECT_ARCHIVED' } });
            await expect(createChecklist(owner, p.id, content('After'))).rejects.toMatchObject({ status: 409, details: { reason: 'PROJECT_ARCHIVED' } });
        });

        it('a checklist named under another scope is not found', async () => {
            const c = await createChecklist(owner, null, content('Scoped'));
            await expect(archiveChecklist(owner, projectId, c.checklist.id)).rejects.toMatchObject({ status: 404 });
        });
    });

    describe('versions', () => {
        it('a save writes the next version, keeps keys, and the old version stays readable', async () => {
            const first = (await createChecklist(owner, null, content('Closing'))).checklist;
            await expect(saveChecklistVersion(owner, null, first.id, content('Closing'), undefined)).rejects.toMatchObject({ status: 428 });
            const outside = first.current.sections[0]!;
            const changed: ChecklistContentInput = {
                name: 'Closing',
                description: 'Before the doors close',
                sections: [
                    { sectionKey: outside.sectionKey, title: 'Outside', checks: [{ checkKey: outside.checks[0]!.checkKey, title: 'Gate locked and chained' }] },
                    { title: 'New', checks: [{ title: 'Bins out' }] },
                ],
            };
            const second = await saveChecklistVersion(owner, null, first.id, changed, 1);
            expect(second.versionSaved).toBe(true);
            expect(second.checklist.currentVersionNumber).toBe(2);
            expect(second.checklist.current.sections[0]!.sectionKey).toBe(outside.sectionKey);
            expect(second.checklist.current.sections[0]!.checks[0]!.checkKey).toBe(outside.checks[0]!.checkKey);
            expect(second.checklist.current.contentHash).not.toBe(first.current.contentHash);
            expect((await getChecklistVersion(viewer, first.id, 1)).sections[0]!.checks.map((k) => k.title)).toEqual(['Gate locked', 'Lights on']);
            expect((await listChecklistVersions(viewer, first.id)).map((v) => v.number)).toEqual([2, 1]);
            expect(await audits(first.id, 'CHECKLIST_VERSION_SAVED')).toBe(1);
            // The version moved: a save based on 1 is a conflict.
            await expect(saveChecklistVersion(owner, null, first.id, content('Closing'), 1)).rejects.toMatchObject({ status: 409 });
            // The same content, keys and all, writes nothing.
            const same = await saveChecklistVersion(owner, null, first.id, asInput(second.checklist), 2);
            expect(same.versionSaved).toBe(false);
            expect(same.checklist.currentVersionNumber).toBe(2);
        });

        it('refuses a key the replaced version did not hold, or one named twice', async () => {
            const c = (await createChecklist(owner, null, content('Keys'))).checklist;
            const bad = { name: 'Keys', sections: [{ sectionKey: 'made-up', title: 'A', checks: [{ title: 'x' }] }] };
            await expect(saveChecklistVersion(owner, null, c.id, bad, 1)).rejects.toMatchObject({ status: 400, details: { reason: 'CHECKLIST_KEY_UNKNOWN' } });
            const key = c.current.sections[0]!.checks[0]!.checkKey;
            const twice = { name: 'Keys', sections: [{ title: 'A', checks: [{ checkKey: key, title: 'x' }, { checkKey: key, title: 'y' }] }] };
            await expect(saveChecklistVersion(owner, null, c.id, twice, 1)).rejects.toMatchObject({ status: 400, details: { reason: 'CHECKLIST_KEY_REPEATED' } });
        });

        it('archive and restore are audited; an archived checklist takes no version', async () => {
            const c = (await createChecklist(owner, null, content('Seasonal'))).checklist;
            expect((await archiveChecklist(owner, null, c.id)).archived).toBe(true);
            await expect(saveChecklistVersion(owner, null, c.id, content('Seasonal 2'), 1)).rejects.toMatchObject({ status: 409, details: { reason: 'CHECKLIST_ARCHIVED' } });
            expect((await listChecklists(owner, { workspaceOnly: true })).map((x) => x.id)).not.toContain(c.id);
            expect((await listChecklists(owner, { workspaceOnly: true, includeArchived: true })).map((x) => x.id)).toContain(c.id);
            expect((await restoreChecklist(owner, null, c.id)).archived).toBe(false);
            expect(await audits(c.id, 'CHECKLIST_ARCHIVED')).toBe(1);
            expect(await audits(c.id, 'CHECKLIST_RESTORED')).toBe(1);
        });

        it('a recipient list change is the checklist\'s, audited, and writes no version', async () => {
            const list = await createRecipientList(owner, null, { name: `Leads ${TAG}`, userIds: [] });
            const c = (await createChecklist(owner, null, content('Listed'))).checklist;
            const saved = await saveChecklistVersion(owner, null, c.id, { ...asInput(c), recipientListId: list.id }, 1);
            expect(saved.versionSaved).toBe(false);
            expect(saved.checklist.recipientListId).toBe(list.id);
            expect(await audits(c.id, 'CHECKLIST_UPDATED')).toBe(1);
        });
    });

    describe('the frozen version (triggers)', () => {
        it('refuses an update and a direct delete of a version, a section or a check, for any writer', async () => {
            const c = (await createChecklist(owner, null, content('Frozen'))).checklist;
            const version = await prisma.checklistVersion.findFirst({ where: { checklistId: c.id } });
            await expect(prisma.checklistVersion.update({ where: { id: version!.id }, data: { name: 'Changed' } })).rejects.toThrow(/frozen|CHECKLIST/i);
            await expect(prisma.checklistSection.updateMany({ where: { versionId: version!.id }, data: { title: 'Changed' } })).rejects.toThrow();
            await expect(prisma.checklistCheck.updateMany({ where: { versionId: version!.id }, data: { title: 'Changed' } })).rejects.toThrow();
            await expect(prisma.checklistCheck.deleteMany({ where: { versionId: version!.id } })).rejects.toThrow();
            await expect(runInTenantContext(owner, (db) => db.checklist.deleteMany({ where: { id: c.id } }))).rejects.toThrow(/permission denied/);
        });

        it("admits the rotations' re-wrap of an encrypted column alone", async () => {
            const c = (await createChecklist(owner, null, content('Rewrap'))).checklist;
            const check = await prisma.checklistCheck.findFirst({ where: { tenantId, title: 'Lights on', section: { version: { checklistId: c.id } } } });
            await expect(prisma.$executeRawUnsafe(`UPDATE "ChecklistCheck" SET "guidance" = 'v2:rewrapped' WHERE "id" = $1`, check!.id)).resolves.toBe(1);
            await expect(prisma.$executeRawUnsafe(`UPDATE "ChecklistCheck" SET "guidance" = 'plain' WHERE "id" = $1`, check!.id)).rejects.toThrow();
            await expect(prisma.$executeRawUnsafe(`UPDATE "ChecklistCheck" SET "guidance" = 'v2:again', "title" = 'x' WHERE "id" = $1`, check!.id)).rejects.toThrow();
        });

        it('refuses at commit a version with no section', async () => {
            const c = (await createChecklist(owner, null, content('Empty'))).checklist;
            await expect(
                prisma.checklistVersion.create({
                    data: { tenantId, checklistId: c.id, number: 9, name: 'Empty', contentHash: 'a'.repeat(64), createdByUserId: owner.userId },
                }),
            ).rejects.toThrow(/CHECKLIST_EMPTY/);
        });

        it("a project's delete cascades through its checklists' versions", async () => {
            const team = (await prisma.team.findFirst({ where: { tenantId } }))!;
            const p = await createProject(owner, { teamId: team.id, name: 'Gone', keyPrefix: 'GON' });
            const c = (await createChecklist(owner, p.id, content('Doomed'))).checklist;
            await prisma.project.delete({ where: { id: p.id } });
            expect(await prisma.checklist.count({ where: { id: c.id } })).toBe(0);
            expect(await prisma.checklistVersion.count({ where: { checklistId: c.id } })).toBe(0);
        });
    });

    describe('project templates', () => {
        it('carry a project\'s checklists by value and make them again, without signers or keys', async () => {
            const team = (await prisma.team.findFirst({ where: { tenantId } }))!;
            const source = await createProject(owner, { teamId: team.id, name: 'Source', keyPrefix: 'SRC' });
            await createChecklist(owner, source.id, {
                name: 'Handover',
                sections: [{ title: 'Keys', signOffRequired: true, defaultSignerUserId: member.userId, checks: [{ title: 'Keys returned', failNeedsWorkItem: true, workItemTypeId: typeId }] }],
            });
            const template = await saveProjectAsTemplate(owner, { fromProjectId: source.id, name: `With checklists ${TAG}` });
            const made = await createProject(owner, { teamId: team.id, name: 'Copy', keyPrefix: 'CPY', templateId: template.id });
            const copies = await listChecklists(owner, { projectId: made.id });
            expect(copies.map((c) => c.name)).toEqual(['Handover']);
            const copy = await getChecklist(owner, copies[0]!.id);
            expect(copy.currentVersionNumber).toBe(1);
            expect(copy.current.sections[0]).toMatchObject({ title: 'Keys', signOffRequired: true, defaultSignerUserId: null });
            expect(copy.current.sections[0]!.checks[0]).toMatchObject({ title: 'Keys returned', failNeedsWorkItem: true, workItemTypeId: typeId });
        });
    });

    it('the audit chain verifies', async () => {
        expect((await verifyAuditChain(tenantId, prisma)).valid).toBe(true);
    });

    describe('two-tenant isolation as app_user', () => {
        let checklistId = '';
        beforeAll(async () => {
            checklistId = (await createChecklist(owner, projectId, content('Isolated'))).checklist.id;
        });
        const snapshotA = async () => ({
            checklists: await prisma.checklist.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
            versions: await prisma.checklistVersion.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
            sections: await prisma.checklistSection.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
            checks: await prisma.checklistCheck.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
        });

        it("B reads and counts none of A's rows", async () => {
            expect(await runInTenantContext(outsider, (db) => db.checklist.count({}))).toBe(0);
            expect(await runInTenantContext(outsider, (db) => db.checklistVersion.count({}))).toBe(0);
            expect(await runInTenantContext(outsider, (db) => db.checklistSection.count({}))).toBe(0);
            expect(await runInTenantContext(outsider, (db) => db.checklistCheck.count({}))).toBe(0);
            expect(await runInTenantContext(owner, (db) => db.checklistVersion.count({ where: { checklistId } }))).toBe(1);
            await expect(listChecklists(outsider)).resolves.toEqual([]);
            await expect(getChecklist(outsider, checklistId)).rejects.toMatchObject({ status: 404 });
        });

        it("B changes none of A's rows and cannot create one in A", async () => {
            const before = await snapshotA();
            const updated = await runInTenantContext(outsider, (db) => db.checklist.updateMany({ where: { tenantId }, data: { name: 'Hijacked' } }));
            expect(updated.count).toBe(0);
            expect(await snapshotA()).toEqual(before);
            await expect(
                runInTenantContext(outsider, (db) => db.checklist.create({ data: { tenantId, name: 'Planted', createdByUserId: outsider.userId } })),
            ).rejects.toThrow();
            const version = before.versions.find((v) => v.checklistId === checklistId)!;
            await expect(
                runInTenantContext(outsider, (db) =>
                    db.checklistSection.create({ data: { tenantId, versionId: version.id, sectionKey: 'k', position: 9, title: 'x', signOffRequired: false, contentHash: 'b'.repeat(64) } }),
                ),
            ).rejects.toThrow();
        });
    });
});
