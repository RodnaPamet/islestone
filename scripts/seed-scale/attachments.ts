/**
 * The scale seed's attachments (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Performance"), so the item detail's attachments read, the comment
 * attachments read and the search over file names
 * meet real volume:
 *
 *   - One live item in ten carries one to three listed attachments, one live
 *     item comment in twenty one or two. A twentieth of the attachments are
 *     removed (soft-deleted, inside the purge window).
 *   - Each attachment names its own `StoredFile`, CLEAN, with its derived key
 *     (`tenants/<tenantId>/files/<yyyy>/<mm>/<id>`), a hash, a detected type
 *     and its name encrypted with the workspace's key, as the file check
 *     writes them. No object is written to any store: a seeded file's bytes
 *     are missing, so a download of one fails; the reads measured here never
 *     open the bytes.
 *   - Each live attachment's name has its `AttachmentSearchVector`, computed
 *     by PostgreSQL through the seam's bulk path
 *     (`SearchVectorRepository.insertAttachmentNamesBulkForSeed`), so the
 *     file-name search's plan check meets real volume (decision 452). Names
 *     mix Bulgarian and English words, so both halves of the configuration
 *     are exercised.
 *   - The workspace's `TenantFileUsage` counts the stored bytes.
 *
 * Written as the database superuser in bulk, as the bulk half writes items:
 * no audit entry.
 *
 * Written fresh for Islestone.
 */
import { createHash } from 'node:crypto';

import type { Prisma, PrismaClient } from '@prisma/client';

import { SEED_BULK_MAX, SearchVectorRepository } from '../../src/app-layer/repositories/SearchVectorRepository';
import { encryptWithKey } from '../../src/lib/security/encryption';
import { getTenantDek } from '../../src/lib/security/tenant-key-manager';

import { stream, type Rng } from './random';
import type { SeedEnv, SeedWorkspace } from './workspace';
import { DAY_MS } from './workspace';

export const ATTACHMENT_RATIOS = {
    /** Share of live items with attachments, one to three each. */
    items: 0.1,
    /** Share of live item comments with attachments, one or two each. */
    comments: 0.05,
    /** Share of attachments removed (soft-deleted). */
    removed: 0.05,
} as const;

/** The words the seed's file names are made of (the plan checks search `отчет`). */
const NAME_WORDS = ['отчет', 'договор', 'фактура', 'протокол', 'спецификация', 'оферта', 'report', 'invoice', 'contract', 'minutes', 'design', 'budget'] as const;

const TYPES: ReadonlyArray<{ ext: string; contentType: string }> = [
    { ext: 'pdf', contentType: 'application/pdf' },
    { ext: 'png', contentType: 'image/png' },
    { ext: 'jpg', contentType: 'image/jpeg' },
    { ext: 'docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    { ext: 'xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
];

/** A plausible file name: words, a number, an extension (`Отчет_за_Q3 2026.pdf`). */
export function seedFileName(rng: Rng): { name: string; contentType: string } {
    const type = rng.pick(TYPES);
    const first = rng.pick(NAME_WORDS);
    const second = rng.chance(0.5) ? `_${rng.pick(NAME_WORDS)}` : '';
    const stem = `${first.charAt(0).toUpperCase()}${first.slice(1)}${second} ${rng.int(1, 999)}`;
    return { name: `${stem}.${type.ext}`, contentType: type.contentType };
}

const monthPath = (at: Date) => `${at.getUTCFullYear()}/${String(at.getUTCMonth() + 1).padStart(2, '0')}`;

interface Parent {
    workItemId: string;
    commentId: string | null;
    createdAt: Date;
}

/** Every attachment of one workspace. */
export async function seedAttachments(env: SeedEnv, bulk: PrismaClient, ws: SeedWorkspace): Promise<number> {
    const rng = stream(env.seed, `${ws.slug}:attachments`);
    const items = await bulk.$queryRaw<Array<{ id: string; createdAt: Date }>>`
        SELECT "id", "createdAt" FROM "WorkItem" WHERE "tenantId" = ${ws.tenantId} AND "deletedAt" IS NULL ORDER BY "id"`;
    const comments = await bulk.$queryRaw<Array<{ id: string; workItemId: string; createdAt: Date }>>`
        SELECT c."id", c."workItemId", c."createdAt" FROM "Comment" c
          JOIN "WorkItem" w ON w."id" = c."workItemId" AND w."tenantId" = c."tenantId"
         WHERE c."tenantId" = ${ws.tenantId} AND c."workItemId" IS NOT NULL AND c."deletedAt" IS NULL AND w."deletedAt" IS NULL
         ORDER BY c."id"`;
    const parents: Parent[] = [];
    for (const item of items) {
        if (!rng.chance(ATTACHMENT_RATIOS.items)) continue;
        for (let n = rng.int(1, 3); n > 0; n--) parents.push({ workItemId: item.id, commentId: null, createdAt: item.createdAt });
    }
    for (const comment of comments) {
        if (!rng.chance(ATTACHMENT_RATIOS.comments)) continue;
        for (let n = rng.int(1, 2); n > 0; n--) parents.push({ workItemId: comment.workItemId, commentId: comment.id, createdAt: comment.createdAt });
    }

    const dek = await getTenantDek(ws.tenantId);
    let stored = 0n;
    let vectors = 0;
    for (let start = 0; start < parents.length; start += SEED_BULK_MAX) {
        const page = parents.slice(start, start + SEED_BULK_MAX);
        const files: Prisma.StoredFileCreateManyInput[] = [];
        const attachments: Prisma.AttachmentCreateManyInput[] = [];
        const names: Array<{ attachmentId: string; workItemId: string; commentId: string | null; plaintext: string }> = [];
        for (const p of page) {
            const fileId = rng.id();
            const attachmentId = rng.id();
            const at = new Date(Math.min(env.anchor.getTime() - DAY_MS, p.createdAt.getTime() + rng.int(0, 20) * DAY_MS));
            const { name, contentType } = seedFileName(rng);
            const byteCount = BigInt(rng.int(2_000, 4_000_000));
            const uploader = rng.pick(ws.writers).userId;
            stored += byteCount;
            files.push({
                id: fileId,
                tenantId: ws.tenantId,
                storageKey: `tenants/${ws.tenantId}/files/${monthPath(at)}/${fileId}`,
                provider: 'LOCAL',
                fileName: encryptWithKey(dek, name),
                contentType,
                byteCount,
                sha256: createHash('sha256').update(`${ws.slug}:${fileId}`).digest('hex'),
                check: 'CLEAN',
                checkEngine: 'seed',
                checkedAt: at,
                uploadedByUserId: uploader,
                createdAt: at,
                updatedAt: at,
            });
            const removed = rng.chance(ATTACHMENT_RATIOS.removed);
            attachments.push({
                id: attachmentId,
                tenantId: ws.tenantId,
                storedFileId: fileId,
                parent: p.commentId === null ? 'WORK_ITEM' : 'COMMENT',
                workItemId: p.workItemId,
                commentId: p.commentId,
                createdByUserId: uploader,
                createdAt: at,
                ...(removed ? { deletedAt: new Date(env.anchor.getTime() - rng.int(1, 20) * DAY_MS), deletionId: rng.id() } : {}),
            });
            if (!removed) names.push({ attachmentId, workItemId: p.workItemId, commentId: p.commentId, plaintext: name });
        }
        // guardrail-allow: n+1 — one page of SEED_BULK_MAX attachments per transaction.
        await bulk.$transaction(async (tx) => {
            await tx.storedFile.createMany({ data: files });
            await tx.attachment.createMany({ data: attachments });
            vectors += await SearchVectorRepository.insertAttachmentNamesBulkForSeed(tx, { tenantId: ws.tenantId }, names);
        }, { timeout: 120_000 });
    }
    await bulk.tenantFileUsage.upsert({
        where: { tenantId: ws.tenantId },
        create: { tenantId: ws.tenantId, byteCount: stored },
        update: { byteCount: stored },
    });
    env.log(`${ws.slug}: ${parents.length} attachments, ${vectors} attachment-name vectors`);
    return parents.length;
}
