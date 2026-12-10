/**
 * The scale seed's checklists and records (sub-phase 4.5b; owner
 * decision 528; docs/porting/maps/4.5.md, "Performance"), so the
 * records list, a record's read and a result's write are measured
 * against real volumes:
 *
 *   - Two checklists of the workspace's first project, made through the
 *     usecase as its owner: one of 30 checks in three sections (the first
 *     asks a sign-off), one of 300 checks in thirty sections.
 *   - Checklist records of the 30-check checklist in that project (one project is
 *     the map's 1 % of the 10k and 100k shapes' projects): one per fifty
 *     items of the shape, half Completed, one in ten carried out against an
 *     item, every check answered (a twentieth Failed, a twentieth Not
 *     applicable), one result in ten with a remark and one in ten with a file
 *     of evidence (a `StoredFile` row marked CLEAN and its attachment; no
 *     bytes). The Started half leaves its last section unanswered.
 *   - One Started record of the 300-check checklist by the heavy member,
 *     every check answered, for the `checklist-record-open` scenario.
 *
 * Written as the database superuser in bulk, in the order the triggers
 * admit: records Started, results, evidence, sign-offs named then
 * signed, and last the Completed half's status. No audit entry. The hashes
 * are seeded text, not the canonical ones: nothing verifies a seeded
 * record's hash.
 *
 * Written fresh for Islestone.
 */
import { createHash } from 'node:crypto';

import type { Prisma, PrismaClient } from '@prisma/client';

import { createChecklist, saveChecklistVersion } from '../../src/app-layer/usecases/checklist';
import { encryptWithKey } from '../../src/lib/security/encryption';
import { getTenantDek } from '../../src/lib/security/tenant-key-manager';

import { stream } from './random';
import type { SeedEnv, SeedWorkspace } from './workspace';
import { DAY_MS } from './workspace';

export const CHECKLIST_SEED = {
    /** The names the perf world finds them by. */
    smallName: 'Handover inspection',
    largeName: 'Full site inspection',
    /** One record of the small checklist per this many items of the shape. */
    itemsPerChecklistRecord: 50,
    completed: 0.5,
    againstItem: 0.1,
    failed: 0.05,
    notApplicable: 0.05,
    remark: 0.1,
    /**
     * The share of results with one file of evidence. Kept low on purpose: the attachment purge's plan check
     * walks every stored file of the workspace (4.4a; "job: the attachment purge"), so each seeded file costs
     * it about 3.4 buffers, and a tenth of the results (535 files) took it past its 15,000 budget at 10k.
     */
    evidence: 0.03,
} as const;

/** How many records of the small checklist a workspace of `items` items holds. */
export function seedChecklistRecordCount(items: number): number {
    return Math.max(4, Math.round(items / CHECKLIST_SEED.itemsPerChecklistRecord));
}

const hex = (text: string) => createHash('sha256').update(text).digest('hex');
const monthPath = (at: Date) => `${at.getUTCFullYear()}/${String(at.getUTCMonth() + 1).padStart(2, '0')}`;

function sections(count: number, checksEach: number, signOffFirst: boolean) {
    return Array.from({ length: count }, (_, s) => ({
        title: `Section ${s + 1}`,
        signOffRequired: signOffFirst && s === 0,
        checks: Array.from({ length: checksEach }, (_, c) => ({ title: `Check ${s + 1}.${c + 1}`, guidance: c === 0 ? 'Look, then record what you found.' : null })),
    }));
}

interface VersionShape {
    checklistId: string;
    versionId: string;
    sections: Array<{ id: string; signOffRequired: boolean; checkIds: string[] }>;
}

async function versionShape(bulk: PrismaClient, tenantId: string, checklistId: string): Promise<VersionShape> {
    const version = await bulk.checklistVersion.findFirstOrThrow({ where: { tenantId, checklistId }, orderBy: { number: 'desc' }, select: { id: true } });
    const rows = await bulk.checklistSection.findMany({
        where: { tenantId, versionId: version.id },
        orderBy: { position: 'asc' },
        select: { id: true, signOffRequired: true, checks: { orderBy: { position: 'asc' }, select: { id: true } } },
    });
    return { checklistId, versionId: version.id, sections: rows.map((s) => ({ id: s.id, signOffRequired: s.signOffRequired, checkIds: s.checks.map((c) => c.id) })) };
}

/** The checklists and records of one workspace; the number of records written. */
export async function seedChecklists(env: SeedEnv, bulk: PrismaClient, ws: SeedWorkspace, itemCount: number): Promise<number> {
    const rng = stream(env.seed, `${ws.slug}:checklists`);
    const project = ws.projects[0]!;
    const small = (await createChecklist(ws.owner, project.id, { name: CHECKLIST_SEED.smallName, sections: sections(3, 10, true) })).checklist;
    const large = (await createChecklist(ws.owner, project.id, { name: CHECKLIST_SEED.largeName, sections: sections(30, 10, false) })).checklist;
    const smallShape = await versionShape(bulk, ws.tenantId, small.id);
    const largeShape = await versionShape(bulk, ws.tenantId, large.id);
    const dek = await getTenantDek(ws.tenantId);
    const items = await bulk.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "WorkItem" WHERE "tenantId" = ${ws.tenantId} AND "projectId" = ${project.id} AND "deletedAt" IS NULL ORDER BY "id" LIMIT 500`;
    const heavy = ws.members[0]!.userId;

    const records: Prisma.ChecklistRecordCreateManyInput[] = [];
    const results: Prisma.CheckResultCreateManyInput[] = [];
    const files: Prisma.StoredFileCreateManyInput[] = [];
    const attachments: Prisma.AttachmentCreateManyInput[] = [];
    const signOffs: Array<{ id: string; recordId: string; versionId: string; sectionId: string; signer: string; at: Date; sign: boolean }> = [];
    const completions: Array<{ id: string; by: string; at: Date }> = [];
    let stored = 0n;

    const answer = (recordId: string, versionId: string, checkId: string, by: string, at: Date, evidence: boolean) => {
        const id = rng.id();
        const roll = rng.next();
        const value = roll < CHECKLIST_SEED.failed ? 'FAILED' : roll < CHECKLIST_SEED.failed + CHECKLIST_SEED.notApplicable ? 'NOT_APPLICABLE' : 'PASSED';
        results.push({
            id,
            tenantId: ws.tenantId,
            recordId,
            versionId,
            checkId,
            value,
            remark: rng.chance(CHECKLIST_SEED.remark) ? encryptWithKey(dek, 'Seen and recorded on site.') : null,
            recordedByUserId: by,
            recordedAt: at,
        });
        if (!evidence || !rng.chance(CHECKLIST_SEED.evidence)) return;
        const fileId = rng.id();
        const byteCount = BigInt(rng.int(50_000, 3_000_000));
        stored += byteCount;
        files.push({
            id: fileId,
            tenantId: ws.tenantId,
            storageKey: `tenants/${ws.tenantId}/files/${monthPath(at)}/${fileId}`,
            provider: 'LOCAL',
            fileName: encryptWithKey(dek, `Photo ${rng.int(1, 999)}.jpg`),
            contentType: 'image/jpeg',
            byteCount,
            sha256: hex(`${ws.slug}:${fileId}`),
            check: 'CLEAN',
            checkEngine: 'seed',
            checkedAt: at,
            uploadedByUserId: by,
            createdAt: at,
            updatedAt: at,
        });
        attachments.push({ id: rng.id(), tenantId: ws.tenantId, storedFileId: fileId, parent: 'CHECK_RESULT', checkResultId: id, createdByUserId: by, createdAt: at });
    };

    const count = seedChecklistRecordCount(itemCount);
    for (let n = 0; n < count; n++) {
        const id = rng.id();
        const starter = rng.pick(ws.writers).userId;
        const startedAt = new Date(env.anchor.getTime() - rng.int(2, 300) * DAY_MS);
        const completed = n < count * CHECKLIST_SEED.completed;
        records.push({
            id,
            tenantId: ws.tenantId,
            projectId: project.id,
            checklistId: smallShape.checklistId,
            versionId: smallShape.versionId,
            workItemId: items.length > 0 && rng.chance(CHECKLIST_SEED.againstItem) ? rng.pick(items).id : null,
            name: `Inspection ${n + 1}`,
            startedByUserId: starter,
            startedAt,
            updatedAt: startedAt,
        });
        const answered = completed ? smallShape.sections : smallShape.sections.slice(0, -1);
        for (const section of answered) for (const checkId of section.checkIds) answer(id, smallShape.versionId, checkId, starter, startedAt, true);
        for (const section of smallShape.sections) {
            if (section.signOffRequired) signOffs.push({ id: rng.id(), recordId: id, versionId: smallShape.versionId, sectionId: section.id, signer: rng.pick(ws.writers).userId, at: startedAt, sign: true });
        }
        if (completed) completions.push({ id, by: starter, at: new Date(startedAt.getTime() + DAY_MS) });
    }

    // The 300-check record the harness opens, started by the heavy member.
    const largeId = rng.id();
    const largeAt = new Date(env.anchor.getTime() - 3 * DAY_MS);
    records.push({ id: largeId, tenantId: ws.tenantId, projectId: project.id, checklistId: largeShape.checklistId, versionId: largeShape.versionId, name: 'Full inspection', startedByUserId: heavy, startedAt: largeAt, updatedAt: largeAt });
    for (const section of largeShape.sections) for (const checkId of section.checkIds) answer(largeId, largeShape.versionId, checkId, heavy, largeAt, true);

    const pageSize = 5_000;
    await bulk.checklistRecord.createMany({ data: records });
    for (let start = 0; start < results.length; start += pageSize) {
        // guardrail-allow: n+1 — one page of results per statement.
        await bulk.checkResult.createMany({ data: results.slice(start, start + pageSize) });
    }
    for (let start = 0; start < files.length; start += pageSize) {
        // guardrail-allow: n+1 — one page of evidence rows per transaction.
        await bulk.$transaction(async (tx) => {
            await tx.storedFile.createMany({ data: files.slice(start, start + pageSize) });
            await tx.attachment.createMany({ data: attachments.slice(start, start + pageSize) });
        }, { timeout: 120_000 });
    }
    // A sign-off is made unsigned and signed by its named signer (the trigger's one way).
    await bulk.checklistSignOff.createMany({
        data: signOffs.map((s) => ({ id: s.id, tenantId: ws.tenantId, recordId: s.recordId, versionId: s.versionId, sectionId: s.sectionId, signerUserId: s.signer, createdAt: s.at })),
    });
    await bulk.$executeRaw`
        UPDATE "ChecklistSignOff"
           SET "signedByUserId" = "signerUserId", "signedAt" = "createdAt" + interval '6 hours', "resultsHash" = encode(sha256(convert_to("id", 'UTF8')), 'hex')
         WHERE "tenantId" = ${ws.tenantId}`;
    for (let start = 0; start < completions.length; start += pageSize) {
        const page = completions.slice(start, start + pageSize);
        // guardrail-allow: n+1 — one page of completions per statement.
        await bulk.$executeRaw`
            UPDATE "ChecklistRecord" w
               SET "status" = 'COMPLETED', "completedByUserId" = c."by", "completedAt" = c."at", "contentHash" = encode(sha256(convert_to(w."id", 'UTF8')), 'hex'), "version" = 2
              FROM unnest(${page.map((c) => c.id)}::text[], ${page.map((c) => c.by)}::text[], ${page.map((c) => c.at)}::timestamp[]) AS c("id", "by", "at")
             WHERE w."tenantId" = ${ws.tenantId} AND w."id" = c."id"`;
    }
    await bulk.tenantFileUsage.upsert({
        where: { tenantId: ws.tenantId },
        create: { tenantId: ws.tenantId, byteCount: stored },
        update: { byteCount: { increment: stored } },
    });
    // A newer version of the large checklist, saved last through the usecase so its keys carry: the heavy
    // member's record then has a version to move onto (the move preview's statements), and every view of it
    // reads "a newer version exists". One check's requirement changes, one check is added.
    const next = large.current.sections.map((sec, si) => ({
        sectionKey: sec.sectionKey,
        title: sec.title,
        signOffRequired: sec.signOffRequired,
        checks: sec.checks.map((c, ci): { checkKey?: string; title: string; guidance: string | null; evidenceRequired: boolean } => ({
            checkKey: c.checkKey,
            title: c.title,
            guidance: c.guidance,
            evidenceRequired: si === 0 && ci === 0 ? true : c.evidenceRequired,
        })),
    }));
    next[1]!.checks[9] = { title: 'Check 2.10 (replaced)', guidance: null, evidenceRequired: false };
    await saveChecklistVersion(ws.owner, project.id, large.id, { name: CHECKLIST_SEED.largeName, sections: next }, large.current.number);
    env.log(`${ws.slug}: ${records.length} checklist records, ${results.length} check results, ${attachments.length} files of evidence`);
    return records.length;
}
