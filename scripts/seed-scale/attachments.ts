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
import { configuredStorageName, derivedKey, getStorageByName } from '../../src/lib/storage';
import { getTenantDek } from '../../src/lib/security/tenant-key-manager';

import { stream, type Rng } from './random';
import type { SeedEnv, SeedWorkspace } from './workspace';
import { DAY_MS } from './workspace';

export const ATTACHMENT_RATIOS = {
    /** Share of live items with attachments, one to three each. */
    items: 0.1,
    /** Share of live item comments with attachments, one or two each. */
    comments: 0.05,
    /** Share of live pages with listed attachments, one to three each (4.4c). */
    pages: 0.1,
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
    workItemId: string | null;
    /** A page's own file, or a page comment's (4.4c). */
    pageId: string | null;
    commentId: string | null;
    createdAt: Date;
}

/**
 * How many image and how many PDF attachments of a workspace hold real bytes
 * (4.4c, decision 519): the first of each among the live files of items, so
 * the `file-preview` scenario streams a stored preview copy and a PDF.
 */
export const SEED_BYTES_SAMPLE = 12;
/** The check engine that marks a seeded file whose bytes exist (`writeSeedFileBytes` writes them again after a restored dump). */
export const SEED_BYTES_ENGINE = 'seed-bytes';
/** The sampled files' name stem: "Seed sample 3.png". */
export const SEED_SAMPLE_NAME = 'Seed sample';
const SEED_IMAGE = { width: 640, height: 400 } as const;

/** The bytes of one sampled file, from its id alone: the same on every run. */
export async function seedBytesFor(fileId: string, contentType: string): Promise<{ bytes: Buffer; preview: Buffer | null; thumbnail: Buffer | null }> {
    const hue = createHash('sha256').update(fileId).digest();
    if (contentType === 'image/png') {
        const { default: sharp } = await import('sharp');
        const base = sharp({ create: { width: SEED_IMAGE.width, height: SEED_IMAGE.height, channels: 3, background: { r: hue[0]!, g: hue[1]!, b: hue[2]! } } });
        const bytes = await base.clone().png().toBuffer();
        const preview = await sharp(bytes).webp({ quality: 80 }).toBuffer();
        const thumbnail = await sharp(bytes).resize(256, 256, { fit: 'inside' }).webp({ quality: 70 }).toBuffer();
        return { bytes, preview, thumbnail };
    }
    // A one-page PDF that names its file: small, valid, and different per file.
    const text = `Islestone seed ${fileId}`;
    const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    let pdf = '%PDF-1.4\n';
    const offsets: number[] = [];
    objects.forEach((body, i) => {
        offsets.push(pdf.length);
        pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return { bytes: Buffer.from(pdf, 'latin1'), preview: null, thumbnail: null };
}

/** The local store, when the seed's environment configures one; otherwise `null` and no bytes are written. */
function seedStore() {
    return configuredStorageName() === 'local' ? getStorageByName('local') : null;
}

async function writeObjects(row: { storageKey: string; previewKey: string | null; thumbnailKey: string | null; contentType: string }, made: Awaited<ReturnType<typeof seedBytesFor>>): Promise<boolean> {
    const store = seedStore();
    if (!store) return false;
    const max = 16 * 1024 * 1024;
    await store.write(row.storageKey, made.bytes, { contentType: row.contentType, maxBytes: max });
    if (row.previewKey && made.preview) await store.write(row.previewKey, made.preview, { contentType: 'image/webp', maxBytes: max });
    if (row.thumbnailKey && made.thumbnail) await store.write(row.thumbnailKey, made.thumbnail, { contentType: 'image/webp', maxBytes: max });
    return true;
}

/**
 * Write the sampled files' bytes again (after a restored dump, whose rows
 * exist and whose objects do not): every `seed-bytes` file of the given
 * workspaces, from its id. Returns how many it wrote; 0 with no local store.
 */
export async function writeSeedFileBytes(bulk: PrismaClient, slugs: readonly string[], log: (line: string) => void): Promise<number> {
    if (!seedStore()) {
        log('no local store configured (STORAGE_PROVIDER=local): the sampled files have no bytes');
        return 0;
    }
    const rows = await bulk.$queryRaw<Array<{ id: string; storageKey: string; previewKey: string | null; thumbnailKey: string | null; contentType: string }>>`
        SELECT f."id", f."storageKey", f."previewKey", f."thumbnailKey", f."contentType"
          FROM "StoredFile" f JOIN "Tenant" t ON t."id" = f."tenantId"
         WHERE t."slug" = ANY (${[...slugs]}::text[]) AND f."checkEngine" = ${SEED_BYTES_ENGINE}
         ORDER BY f."id"`;
    for (const row of rows) {
        // guardrail-allow: n+1 — one write per sampled file (at most 2 × SEED_BYTES_SAMPLE a workspace).
        await writeObjects(row, await seedBytesFor(row.id, row.contentType));
    }
    log(`${rows.length} sampled files' bytes written to the local store`);
    return rows.length;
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
        for (let n = rng.int(1, 3); n > 0; n--) parents.push({ workItemId: item.id, pageId: null, commentId: null, createdAt: item.createdAt });
    }
    for (const comment of comments) {
        if (!rng.chance(ATTACHMENT_RATIOS.comments)) continue;
        for (let n = rng.int(1, 2); n > 0; n--) parents.push({ workItemId: comment.workItemId, pageId: null, commentId: comment.id, createdAt: comment.createdAt });
    }
    const itemParents = parents.length;
    // Pages and page comments (4.4c), from a stream of their own after the items': the items' files are the ones they were before.
    const pageRng = stream(env.seed, `${ws.slug}:page-attachments`);
    const pages = await bulk.$queryRaw<Array<{ id: string; createdAt: Date }>>`
        SELECT "id", "createdAt" FROM "Page" WHERE "tenantId" = ${ws.tenantId} AND "deletedAt" IS NULL ORDER BY "id"`;
    const pageComments = await bulk.$queryRaw<Array<{ id: string; pageId: string; createdAt: Date }>>`
        SELECT c."id", c."pageId", c."createdAt" FROM "Comment" c
          JOIN "Page" g ON g."id" = c."pageId" AND g."tenantId" = c."tenantId"
         WHERE c."tenantId" = ${ws.tenantId} AND c."pageId" IS NOT NULL AND c."deletedAt" IS NULL AND g."deletedAt" IS NULL
         ORDER BY c."id"`;
    for (const page of pages) {
        if (!pageRng.chance(ATTACHMENT_RATIOS.pages)) continue;
        for (let n = pageRng.int(1, 3); n > 0; n--) parents.push({ workItemId: null, pageId: page.id, commentId: null, createdAt: page.createdAt });
    }
    for (const comment of pageComments) {
        if (!pageRng.chance(ATTACHMENT_RATIOS.comments)) continue;
        parents.push({ workItemId: null, pageId: comment.pageId, commentId: comment.id, createdAt: comment.createdAt });
    }

    const dek = await getTenantDek(ws.tenantId);
    let stored = 0n;
    let vectors = 0;
    const sampled = { 'image/png': 0, 'application/pdf': 0 } as Record<string, number>;
    let bytesWritten = 0;
    for (let start = 0; start < parents.length; start += SEED_BULK_MAX) {
        const page = parents.slice(start, start + SEED_BULK_MAX);
        const files: Prisma.StoredFileCreateManyInput[] = [];
        const attachments: Prisma.AttachmentCreateManyInput[] = [];
        const names: Array<{ attachmentId: string; workItemId: string | null; pageId: string | null; commentId: string | null; plaintext: string }> = [];
        for (const [offset, p] of page.entries()) {
            // The items' files draw from the items' stream, as before 4.4c; the pages' from their own.
            const r = start + offset < itemParents ? rng : pageRng;
            const fileId = r.id();
            const attachmentId = r.id();
            const at = new Date(Math.min(env.anchor.getTime() - DAY_MS, p.createdAt.getTime() + r.int(0, 20) * DAY_MS));
            const seeded = seedFileName(r);
            const contentType = seeded.contentType;
            let name = seeded.name;
            let byteCount = BigInt(r.int(2_000, 4_000_000));
            const uploader = r.pick(ws.writers).userId;
            const removed = r.chance(ATTACHMENT_RATIOS.removed);
            // The sample with real bytes (decision 519): the first live PNGs and PDFs of items themselves.
            const sample = !removed && p.workItemId !== null && p.commentId === null && contentType in sampled && sampled[contentType]! < SEED_BYTES_SAMPLE;
            let sha256 = createHash('sha256').update(`${ws.slug}:${fileId}`).digest('hex');
            let derived: { previewKey: string; thumbnailKey: string; imageWidth: number; imageHeight: number } | null = null;
            const storageKey = `tenants/${ws.tenantId}/files/${monthPath(at)}/${fileId}`;
            if (sample) {
                sampled[contentType]! += 1;
                // A name the harness finds them by (`file-preview` searches file names for it).
                name = `${SEED_SAMPLE_NAME} ${sampled[contentType]}.${contentType === 'image/png' ? 'png' : 'pdf'}`;
                // guardrail-allow: n+1 — at most 2 × SEED_BYTES_SAMPLE files a workspace are made.
                const made = await seedBytesFor(fileId, contentType);
                byteCount = BigInt(made.bytes.byteLength);
                sha256 = createHash('sha256').update(made.bytes).digest('hex');
                if (made.preview) {
                    const key = { tenantId: ws.tenantId, storedFileId: fileId, createdAt: at };
                    derived = { previewKey: derivedKey(key, 'preview'), thumbnailKey: derivedKey(key, 'thumbnail'), imageWidth: SEED_IMAGE.width, imageHeight: SEED_IMAGE.height };
                }
                if (await writeObjects({ storageKey, previewKey: derived?.previewKey ?? null, thumbnailKey: derived?.thumbnailKey ?? null, contentType }, made)) bytesWritten += 1;
            }
            stored += byteCount;
            files.push({
                id: fileId,
                tenantId: ws.tenantId,
                storageKey,
                provider: 'LOCAL',
                fileName: encryptWithKey(dek, name),
                contentType,
                byteCount,
                sha256,
                check: 'CLEAN',
                checkEngine: sample ? SEED_BYTES_ENGINE : 'seed',
                ...(derived ?? {}),
                checkedAt: at,
                uploadedByUserId: uploader,
                createdAt: at,
                updatedAt: at,
            });
            attachments.push({
                id: attachmentId,
                tenantId: ws.tenantId,
                storedFileId: fileId,
                parent: p.commentId !== null ? 'COMMENT' : p.pageId !== null ? 'PAGE' : 'WORK_ITEM',
                workItemId: p.workItemId,
                pageId: p.pageId,
                commentId: p.commentId,
                createdByUserId: uploader,
                createdAt: at,
                ...(removed ? { deletedAt: new Date(env.anchor.getTime() - r.int(1, 20) * DAY_MS), deletionId: r.id() } : {}),
            });
            if (!removed) names.push({ attachmentId, workItemId: p.workItemId, pageId: p.pageId, commentId: p.commentId, plaintext: name });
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
    env.log(
        `${ws.slug}: ${parents.length} attachments (${parents.length - itemParents} on pages and page comments), ${vectors} attachment-name vectors, ` +
            `${sampled['image/png']! + sampled['application/pdf']!} with real bytes (${bytesWritten} written to the local store)`,
    );
    return parents.length;
}
