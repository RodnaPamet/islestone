/**
 * What the database itself refuses of a record (sub-phase 4.5b;
 * `docs/porting/maps/4.5.md`, "The triggers on a record" and "Tests";
 * rule 13, "nothing ended is rewritten"). `checklist-records.test.ts`
 * drives the usecases; this suite writes past them, as `app_user` through
 * `runInTenantContext` and as the login role, and asserts each trigger by the
 * name it raises:
 *
 *   - a signed section's results and evidence, and its sign-off, never change;
 *   - a sign-off is signed only by its named signer, never deleted, and
 *     superseded only by the move;
 *   - a result is never deleted, keeps its record, and is repointed or
 *     marked removed only under the move's marker;
 *   - a cancelled record takes no result, sign-off or evidence, and its
 *     encrypted reason takes the key rotations' re-wrap and nothing else;
 *   - the workspace's own cascade passes every one of them;
 *   - two people saving one check: one write lands and the other is a 409;
 *     a completion racing a result never completes over an unanswered check.
 *
 * Written fresh for Islestone.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PrismaClient } from '@prisma/client';

jest.mock('@/app-layer/jobs/queue', () => ({ enqueue: async () => ({ id: 'job' }) }));

import type { RequestContext } from '@/app-layer/types';
import { createChecklist } from '@/app-layer/usecases/checklist';
import {
    cancelChecklistRecord,
    completeChecklistRecord,
    getChecklistRecord,
    recordCheckResult,
    signChecklistRecordSection,
    startChecklistRecord,
} from '@/app-layer/usecases/checklist-record';
import { createProject } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import type { ChecklistRecordData } from '@/lib/checklists/record-types';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { availableAttachment, TINY_PNG } from '../helpers/file-fixture';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `ctr${Date.now().toString(36)}`;

const fileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctr-files-'));
process.env.STORAGE_PROVIDER = 'local';
process.env.FILE_STORAGE_PATH = path.join(fileRoot, 'store');
process.env.FILE_UPLOAD_STAGING_PATH = path.join(fileRoot, 'staging');
process.env.NEXT_TEST_MODE = '1';
process.env.FILE_CHECK_FAKE_SCANNER = '1';
afterAll(() => fs.rmSync(fileRoot, { recursive: true, force: true }));

const checkOf = (w: ChecklistRecordData, title: string) => w.sections.flatMap((s) => s.checks).find((c) => c.title === title)!;
const sectionOf = (w: ChecklistRecordData, title: string) => w.sections.find((s) => s.title === title)!;

describeFn('what the database refuses of a record', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let member: RequestContext;
    let signer: RequestContext;
    let projectId = '';
    let checklistId = '';
    let signerKey = '';

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        const mk = async (role: 'OWNER' | 'MEMBER', n: string) => {
            const u = await prisma.user.create({ data: { email: `${n}-${TAG}@example.test`, name: n } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            return makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-${n}` });
        };
        const owner = await mk('OWNER', 'Olive');
        member = await mk('MEMBER', 'Max');
        signer = await mk('MEMBER', 'Sid');
        const team = await createTeam(owner, { name: 'Site' });
        projectId = (await createProject(owner, { teamId: team.id, name: 'Depot', keyPrefix: 'DEP' })).id;
        const checklist = (
            await createChecklist(member, projectId, {
                name: 'Closing',
                sections: [
                    { title: 'Outside', signOffRequired: true, checks: [{ title: 'Gate locked' }] },
                    { title: 'Inside', checks: [{ title: 'Alarm set' }, { title: 'Lights off' }] },
                ],
            })
        ).checklist;
        checklistId = checklist.id;
        signerKey = checklist.current.sections[0]!.sectionKey;
    });

    afterAll(async () => {
        await resetDatabase(prisma);
    });

    const start = () => startChecklistRecord(member, { checklistId, projectId, signers: { [signerKey]: signer.userId } });
    const asApp = <T>(fn: Parameters<typeof runInTenantContext<T>>[1]) => runInTenantContext(member, fn);

    it("a signed section's result, evidence and sign-off never change; a result and a sign-off are never deleted", async () => {
        const w = await start();
        const gate = await recordCheckResult(member, w.id, checkOf(w, 'Gate locked').id, { value: 'PASSED', remark: 'Padlock on' });
        const file = await availableAttachment(member, { workItemId: null, checkResultId: gate.result.id, bytes: TINY_PNG, fileName: 'gate.png' });
        const outside = sectionOf(w, 'Outside');

        // Before it is signed: only the named signer's name goes on it, and the sections after it take no result.
        await expect(asApp((db) => db.checklistSignOff.updateMany({ where: { recordId: w.id }, data: { signedByUserId: member.userId, signedAt: new Date(), resultsHash: 'x'.repeat(64) } }))).rejects.toThrow(/SIGN_OFF_ONE_WAY/);
        const version = await prisma.checklistRecord.findFirstOrThrow({ where: { id: w.id }, select: { versionId: true } });
        await expect(
            asApp((db) => db.checkResult.create({ data: { tenantId, recordId: w.id, versionId: version.versionId, checkId: checkOf(w, 'Alarm set').id, value: 'PASSED', recordedByUserId: member.userId } })),
        ).rejects.toThrow(/SECTION_NOT_OPEN/);

        await signChecklistRecordSection(signer, w.id, outside.id);
        await expect(asApp((db) => db.checkResult.update({ where: { id: gate.result.id }, data: { value: 'FAILED' } }))).rejects.toThrow(/SECTION_SIGNED/);
        await expect(asApp((db) => db.attachment.update({ where: { id: file.attachmentId }, data: { deletedAt: new Date() } }))).rejects.toThrow(/SECTION_SIGNED/);
        await expect(asApp((db) => db.checklistSignOff.updateMany({ where: { recordId: w.id }, data: { signedAt: new Date() } }))).rejects.toThrow(/SIGN_OFF_ONE_WAY/);
        await expect(asApp((db) => db.checklistSignOff.updateMany({ where: { recordId: w.id }, data: { supersededAt: new Date() } }))).rejects.toThrow(/SIGN_OFF_ONE_WAY/);
        // The remark's re-wrap passes on a signed section; the same write with another column does not.
        const raw = await prisma.checkResult.findFirstOrThrow({ where: { id: gate.result.id } });
        const rewrapped = raw.remark!.replace(/^v(\d+):/, 'v9:');
        await expect(asApp((db) => db.$executeRaw`UPDATE "CheckResult" SET "remark" = ${rewrapped} WHERE "id" = ${gate.result.id}`)).resolves.toBe(1);
        await expect(asApp((db) => db.$executeRaw`UPDATE "CheckResult" SET "remark" = ${raw.remark}, "version" = "version" + 1 WHERE "id" = ${gate.result.id}`)).rejects.toThrow(/SECTION_SIGNED/);

        // `app_user` holds no DELETE; the login role is refused by the triggers.
        await expect(asApp((db) => db.checkResult.delete({ where: { id: gate.result.id } }))).rejects.toThrow();
        await expect(prisma.checkResult.delete({ where: { id: gate.result.id } })).rejects.toThrow(/never deleted/);
        await expect(prisma.checklistSignOff.deleteMany({ where: { recordId: w.id } })).rejects.toThrow(/never deleted/);
    });

    it('only the move repoints a result, marks one removed or changes the version', async () => {
        const w = await start();
        const gate = await recordCheckResult(member, w.id, checkOf(w, 'Gate locked').id, { value: 'PASSED' });
        await expect(asApp((db) => db.checkResult.update({ where: { id: gate.result.id }, data: { removedInVersionNumber: 2 } }))).rejects.toThrow(/RESULT_VERSION/);
        await expect(asApp((db) => db.checkResult.update({ where: { id: gate.result.id }, data: { checkId: checkOf(w, 'Alarm set').id } }))).rejects.toThrow(/RESULT_VERSION/);
        const other = await start();
        await expect(asApp((db) => db.checkResult.update({ where: { id: gate.result.id }, data: { recordId: other.id } }))).rejects.toThrow(/keeps its record/);
        await expect(asApp((db) => db.checklistRecord.update({ where: { id: w.id }, data: { projectId: 'elsewhere' } }))).rejects.toThrow();
        await expect(asApp((db) => db.checklistRecord.update({ where: { id: w.id }, data: { startedAt: new Date(0) } }))).rejects.toThrow(/RECORD_IDENTITY/);
    });

    it("a cancelled record takes no result, sign-off or evidence, and its reason takes the re-wrap alone", async () => {
        const w = await start();
        const gate = await recordCheckResult(member, w.id, checkOf(w, 'Gate locked').id, { value: 'PASSED' });
        const file = await availableAttachment(member, { workItemId: null, checkResultId: gate.result.id, bytes: TINY_PNG, fileName: 'gate.png' });
        await cancelChecklistRecord(member, w.id, { reason: 'Wrong site' }, w.version);
        const version = await prisma.checklistRecord.findFirstOrThrow({ where: { id: w.id } });
        expect(version.cancelReason).toMatch(/^v\d+:/);

        await expect(asApp((db) => db.checkResult.update({ where: { id: gate.result.id }, data: { value: 'FAILED' } }))).rejects.toThrow(/RECORD_FROZEN/);
        await expect(asApp((db) => db.checklistSignOff.updateMany({ where: { recordId: w.id }, data: { signerUserId: member.userId } }))).rejects.toThrow(/RECORD_FROZEN/);
        await expect(asApp((db) => db.attachment.update({ where: { id: file.attachmentId }, data: { deletedAt: new Date() } }))).rejects.toThrow(/RECORD_FROZEN/);
        await expect(asApp((db) => db.checklistRecord.update({ where: { id: w.id }, data: { status: 'STARTED' } }))).rejects.toThrow(/RECORD_FROZEN/);
        const rewrapped = version.cancelReason!.replace(/^v(\d+):/, 'v9:');
        await expect(asApp((db) => db.$executeRaw`UPDATE "ChecklistRecord" SET "cancelReason" = ${rewrapped} WHERE "id" = ${w.id}`)).resolves.toBe(1);
        await expect(asApp((db) => db.$executeRaw`UPDATE "ChecklistRecord" SET "cancelReason" = ${version.cancelReason}, "name" = 'Edited' WHERE "id" = ${w.id}`)).rejects.toThrow(/RECORD_FROZEN/);
        await expect(asApp((db) => db.$executeRaw`UPDATE "ChecklistRecord" SET "cancelReason" = 'plain text' WHERE "id" = ${w.id}`)).rejects.toThrow(/RECORD_FROZEN/);
    });

    it('two people saving one check: one lands, the other is told; a completion never passes an unanswered check', async () => {
        const w = await start();
        await recordCheckResult(member, w.id, checkOf(w, 'Gate locked').id, { value: 'PASSED' });
        await signChecklistRecordSection(signer, w.id, sectionOf(w, 'Outside').id);
        const alarm = checkOf(w, 'Alarm set');
        const first = await recordCheckResult(member, w.id, alarm.id, { value: 'PASSED' });

        const race = await Promise.allSettled([
            recordCheckResult(member, w.id, alarm.id, { value: 'FAILED' }, first.result.version),
            recordCheckResult(signer, w.id, alarm.id, { value: 'NOT_APPLICABLE' }, first.result.version),
        ]);
        expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const lost = race.find((r) => r.status === 'rejected') as PromiseRejectedResult;
        expect(lost.reason).toMatchObject({ status: 409, details: { reason: 'VERSION_CONFLICT' } });
        expect((await prisma.checkResult.findFirstOrThrow({ where: { id: first.result.id } })).version).toBe(2);

        // "Lights off" has no result: whichever order the two take, the record is complete only with it.
        const now = await getChecklistRecord(member, w.id);
        const both = await Promise.allSettled([completeChecklistRecord(member, w.id, now.version), recordCheckResult(signer, w.id, checkOf(w, 'Lights off').id, { value: 'PASSED' })]);
        const after = await getChecklistRecord(member, w.id);
        const answered = after.sections.flatMap((s) => s.checks).filter((c) => c.result).length;
        if (after.status === 'COMPLETED') expect(answered).toBe(3);
        else expect(both[0]).toMatchObject({ status: 'rejected', reason: { status: 409 } });
    });

    it("a cascade from the record's own row passes every trigger (a purged project, a deleted workspace)", async () => {
        const results = await prisma.checkResult.count({ where: { tenantId } });
        const evidence = await prisma.attachment.count({ where: { tenantId, parent: 'CHECK_RESULT' } });
        expect(results).toBeGreaterThan(0);
        expect(evidence).toBeGreaterThan(0);
        await expect(prisma.checkResult.deleteMany({ where: { tenantId } })).rejects.toThrow(/never deleted/);
        // Signed, cancelled and started ones alike: the rows go with their record.
        await prisma.$executeRaw`DELETE FROM "ChecklistRecord" WHERE "tenantId" = ${tenantId}`;
        expect(await prisma.checkResult.count({ where: { tenantId } })).toBe(0);
        expect(await prisma.checklistSignOff.count({ where: { tenantId } })).toBe(0);
        expect(await prisma.attachment.count({ where: { tenantId, parent: 'CHECK_RESULT' } })).toBe(0);
    });
});
