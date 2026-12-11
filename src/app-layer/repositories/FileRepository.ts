/**
 * Files: stored files, attachments, uploads, the workspace's usage counter and
 * file settings, and the removal queue (sub-phase 4.4a; docs/porting/maps/4.4.md,
 * "The model (4.4a)"; ADR 0017; docs/files.md). Every query filters by
 * `tenantId` (RLS also scopes it) but the two cross-workspace sweeps, which
 * run under a named `runWithoutRls` bypass and read ids only.
 *
 * Locks, in order: the usage row (`lockUsage`), then stored-file or upload
 * rows. Every path that moves bytes between "reserved" and "stored", or out
 * of the workspace, holds the usage row first.
 *
 * Written fresh for Islestone.
 */
import { randomUUID } from 'node:crypto';

import type { AttachmentParent, AttachmentPlacement, FileCheck, FileUploadFailure, Prisma, StorageProvider } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
import { ATTACHMENTS_PER_PARENT, COMMENT_UPLOADS_MAX, EMBEDDED_PER_PAGE } from '@/lib/files/attachments';
import { itemPartNotices, recordNotice, rowNotices, type NoticeIntent, type RowResolver } from '@/lib/live/collector';
import type { RequestContext } from '../types';

type Ctx = Pick<RequestContext, 'tenantId'>;

/** The most rows one page of a sweep, the purge or the removal drain reads. */
export const FILE_SWEEP_PAGE = 500;
export const FILE_REMOVAL_PAGE = 200;

export interface FileSettingsRow {
    maxFileBytes: bigint | null;
    maxWorkspaceBytes: bigint | null;
    attachmentsOn: boolean;
    intakeEmailAttachments: boolean;
    version: number;
}

export interface FileUsageRow {
    byteCount: bigint;
    reservedByteCount: bigint;
}

/** The parent an upload or an attachment names (the CHECK holds the shape). */
export interface FileParentColumns {
    parent: AttachmentParent;
    workItemId: string | null;
    commentId: string | null;
    pageId: string | null;
    intakeRequestId: string | null;
    /** The check result an evidence file belongs to (4.5b, parent `CHECK_RESULT`); absent means none. */
    checkResultId?: string | null;
    /** The checklist record a PDF is filed for (4.5c, parent `CHECKLIST_RECORD`, GENERATED); absent means none. */
    checklistRecordId?: string | null;
    placement: AttachmentPlacement;
}

const settingsSelect = {
    maxFileBytes: true,
    maxWorkspaceBytes: true,
    attachmentsOn: true,
    intakeEmailAttachments: true,
    version: true,
} satisfies Prisma.TenantFileSettingsSelect;

export const uploadSelect = {
    id: true,
    tenantId: true,
    uploadedByUserId: true,
    parent: true,
    workItemId: true,
    commentId: true,
    pageId: true,
    intakeRequestId: true,
    checkResultId: true,
    checklistRecordId: true,
    placement: true,
    fileName: true,
    byteCount: true,
    completedAt: true,
    expiresAt: true,
    storedFileId: true,
    failure: true,
    createdAt: true,
} satisfies Prisma.FileUploadSelect;

export type FileUploadRow = Prisma.FileUploadGetPayload<{ select: typeof uploadSelect }>;

export const storedFileSelect = {
    id: true,
    tenantId: true,
    storageKey: true,
    provider: true,
    byteCount: true,
    sha256: true,
    contentType: true,
    check: true,
    checkEngine: true,
    checkedAt: true,
    checkAttempts: true,
    nextCheckAt: true,
    allowedAt: true,
    uploadedByUserId: true,
    createdAt: true,
} satisfies Prisma.StoredFileSelect;

export type StoredFileRow = Prisma.StoredFileGetPayload<{ select: typeof storedFileSelect }>;

export interface RemovalRow {
    id: bigint;
    tenantId: string;
    storageKey: string;
    provider: StorageProvider;
}

/**
 * A stored file's attachments' items (4.4b): a check's completion, a
 * thumbnail or a removal changes what the items' attachments sections show,
 * so each item gets an `attachments` part notice. Read before the commit.
 */
const resolveFileRows: RowResolver = async (db, tenantId, keys) => {
    const fileIds = keys.filter((k) => k.startsWith('file:')).map((k) => k.slice(5));
    if (fileIds.length === 0) return [];
    const rows = await db.$queryRaw<Array<{ workItemId: string | null; pageId: string | null; recordId: string | null; recordProjectId: string | null; recordVersion: number | null }>>`
        SELECT DISTINCT a."workItemId", a."pageId", r."id" AS "recordId", r."projectId" AS "recordProjectId", r."version" AS "recordVersion"
          FROM "Attachment" a
          LEFT JOIN "ChecklistRecord" r ON r."id" = a."checklistRecordId" AND r."tenantId" = a."tenantId"
         WHERE a."tenantId" = ${tenantId} AND a."storedFileId" = ANY(${fileIds}::text[])`;
    // A checklist record's PDF (4.5c): its record's page shows the PDF's state.
    const records: NoticeIntent[] = rows.flatMap((r) =>
        r.recordId && r.recordProjectId && r.recordVersion !== null
            ? [{ kind: 'checklistRecord' as const, op: 'upsert' as const, id: r.recordId, projectId: r.recordProjectId, version: r.recordVersion }]
            : [],
    );
    return [...parentNotices(rows), ...records];
};

/** The `page` notices of a page's files (4.4c): its Attachments panel, its images and its comments' files re-read. */
function pageFileNotices(pageIds: readonly (string | null | undefined)[]): NoticeIntent[] {
    const ids = [...new Set(pageIds.filter((id): id is string => typeof id === 'string'))];
    return ids.map((pageId) => ({ kind: 'page' as const, op: 'attachments' as const, pageId }));
}

/** The notices of the parents some attachments name: an item's `attachments` part, or its page's files. */
function parentNotices(rows: ReadonlyArray<{ workItemId?: string | null; pageId?: string | null }>): NoticeIntent[] {
    return [...itemPartNotices('attachments', rows.map((r) => r.workItemId)), ...pageFileNotices(rows.map((r) => r.pageId))];
}

function fileNotices(fileIds: readonly string[]) {
    return rowNotices(resolveFileRows, fileIds.map((id) => `file:${id}`));
}

/** What an attachment's row and its file show (4.4b): never the key or the hash. */
export const attachmentReadSelect = {
    id: true,
    parent: true,
    workItemId: true,
    pageId: true,
    commentId: true,
    checkResultId: true,
    checklistRecordId: true,
    intakeRequestId: true,
    placement: true,
    createdByUserId: true,
    createdAt: true,
    storedFile: {
        select: {
            id: true,
            fileName: true,
            byteCount: true,
            contentType: true,
            check: true,
            allowedAt: true,
            storageKey: true,
            thumbnailKey: true,
            previewKey: true,
            imageWidth: true,
            imageHeight: true,
            provider: true,
            createdAt: true,
        },
    },
} satisfies Prisma.AttachmentSelect;

export type AttachmentReadRow = Prisma.AttachmentGetPayload<{ select: typeof attachmentReadSelect }>;

export class FileRepository {
    // ─── Settings ───────────────────────────────────────────────────

    static async getSettings(db: PrismaTx, ctx: Ctx): Promise<FileSettingsRow | null> {
        return db.tenantFileSettings.findUnique({ where: { tenantId: ctx.tenantId }, select: settingsSelect });
    }

    /** Lock the settings row, when there is one, for a versioned change. */
    static async lockSettings(db: PrismaTx, ctx: Ctx): Promise<void> {
        await db.$queryRaw`SELECT "tenantId" FROM "TenantFileSettings" WHERE "tenantId" = ${ctx.tenantId} FOR UPDATE`;
    }

    static async createSettings(db: PrismaTx, ctx: Ctx, data: Omit<FileSettingsRow, 'version'>): Promise<FileSettingsRow> {
        return db.tenantFileSettings.create({ data: { tenantId: ctx.tenantId, ...data }, select: settingsSelect });
    }

    /** One `updateMany` naming the version read: 0 rows when it moved. */
    static async updateSettingsVersioned(db: PrismaTx, ctx: Ctx, version: number, data: Omit<FileSettingsRow, 'version'>): Promise<number> {
        const r = await db.tenantFileSettings.updateMany({
            where: { tenantId: ctx.tenantId, version },
            data: { ...data, version: { increment: 1 } },
        });
        return r.count;
    }

    // ─── Usage ──────────────────────────────────────────────────────

    static async getUsage(db: PrismaTx, ctx: Ctx): Promise<FileUsageRow> {
        const row = await db.tenantFileUsage.findUnique({
            where: { tenantId: ctx.tenantId },
            select: { byteCount: true, reservedByteCount: true },
        });
        return row ?? { byteCount: BigInt(0), reservedByteCount: BigInt(0) };
    }

    /**
     * The workspace's counter row, created when missing and locked `FOR
     * UPDATE`: the first lock every reservation, promotion and removal takes.
     */
    static async lockUsage(db: PrismaTx, ctx: Ctx): Promise<FileUsageRow> {
        await db.$executeRaw`INSERT INTO "TenantFileUsage" ("tenantId", "updatedAt") VALUES (${ctx.tenantId}, now()) ON CONFLICT ("tenantId") DO NOTHING`;
        const rows = await db.$queryRaw<FileUsageRow[]>`
            SELECT "byteCount", "reservedByteCount" FROM "TenantFileUsage" WHERE "tenantId" = ${ctx.tenantId} FOR UPDATE`;
        const row = rows[0];
        if (!row) throw new Error('TenantFileUsage row missing after insert');
        return row;
    }

    /** Write the counters the caller computed under `lockUsage`. */
    static async setUsage(db: PrismaTx, ctx: Ctx, usage: FileUsageRow): Promise<void> {
        await db.tenantFileUsage.update({
            where: { tenantId: ctx.tenantId },
            data: { byteCount: usage.byteCount, reservedByteCount: usage.reservedByteCount },
        });
    }

    // ─── Uploads ────────────────────────────────────────────────────

    static async createUpload(
        db: PrismaTx,
        ctx: Ctx,
        data: FileParentColumns & { uploadedByUserId: string; fileName: string; byteCount: bigint; expiresAt: Date; completedAt: Date | null },
    ): Promise<FileUploadRow> {
        return db.fileUpload.create({ data: { tenantId: ctx.tenantId, ...data }, select: uploadSelect });
    }

    static async findUpload(db: PrismaTx, ctx: Ctx, id: string): Promise<FileUploadRow | null> {
        return db.fileUpload.findFirst({ where: { id, tenantId: ctx.tenantId }, select: uploadSelect });
    }

    /** Lock one upload `FOR UPDATE` and read it (decrypted). */
    static async lockUpload(db: PrismaTx, ctx: Ctx, id: string): Promise<FileUploadRow | null> {
        const locked = await db.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "FileUpload" WHERE "tenantId" = ${ctx.tenantId} AND "id" = ${id} FOR UPDATE`;
        if (locked.length === 0) return null;
        return FileRepository.findUpload(db, ctx, id);
    }

    /** Claim a finished, unclaimed upload for the stored file just made; 0 when another claim won. */
    static async claimUpload(db: PrismaTx, ctx: Ctx, id: string, storedFileId: string): Promise<number> {
        const r = await db.fileUpload.updateMany({
            where: { id, tenantId: ctx.tenantId, storedFileId: null, failure: null, completedAt: { not: null } },
            data: { storedFileId },
        });
        return r.count;
    }

    /** End an upload with a refusal that made no file (`storedFileId` cleared). */
    static async failUpload(db: PrismaTx, ctx: Ctx, id: string, failure: Exclude<FileUploadFailure, 'QUARANTINED' | 'UNCHECKED'>): Promise<void> {
        await db.fileUpload.updateMany({ where: { id, tenantId: ctx.tenantId }, data: { failure, storedFileId: null } });
    }

    /**
     * Let go of a claimed upload whose bytes were lost, so its file can be
     * removed without the cascade taking the row, and mark it expired so the
     * sweep no longer takes it (4.4b's expiry ends it and returns its bytes).
     */
    static async releaseLostUpload(db: PrismaTx, ctx: Ctx, id: string, now: Date): Promise<void> {
        await db.fileUpload.updateMany({ where: { id, tenantId: ctx.tenantId }, data: { storedFileId: null, expiresAt: now } });
    }

    /** Mark the uploads of a held file (QUARANTINED or UNCHECKED), so the uploader can be told which. */
    static async markUploadsHeld(db: PrismaTx, ctx: Ctx, storedFileId: string, failure: 'QUARANTINED' | 'UNCHECKED'): Promise<void> {
        await db.fileUpload.updateMany({ where: { tenantId: ctx.tenantId, storedFileId }, data: { failure } });
    }

    // ─── Stored files and attachments ───────────────────────────────

    static async createPendingFile(
        db: PrismaTx,
        ctx: Ctx,
        data: { provider: StorageProvider; fileName: string; byteCount: bigint; uploadedByUserId: string; nextCheckAt: Date },
    ): Promise<StoredFileRow> {
        return db.storedFile.create({ data: { tenantId: ctx.tenantId, ...data }, select: storedFileSelect });
    }

    static async findFile(db: PrismaTx, ctx: Ctx, id: string): Promise<StoredFileRow | null> {
        return db.storedFile.findFirst({ where: { id, tenantId: ctx.tenantId }, select: storedFileSelect });
    }

    /**
     * Take a PENDING file's check for `leaseUntil`: one conditional write, so
     * two runs of the job never check (and write) the same file at once.
     */
    static async leaseCheck(db: PrismaTx, ctx: Ctx, id: string, now: Date, leaseUntil: Date): Promise<number> {
        const r = await db.storedFile.updateMany({
            where: { id, tenantId: ctx.tenantId, check: 'PENDING', OR: [{ nextCheckAt: null }, { nextCheckAt: { lte: now } }] },
            data: { nextCheckAt: leaseUntil },
        });
        return r.count;
    }

    /** An attempt that gave no answer: count it and say when the next is due. */
    static async recordCheckRetry(db: PrismaTx, ctx: Ctx, id: string, nextCheckAt: Date): Promise<number> {
        const r = await db.storedFile.updateMany({
            where: { id, tenantId: ctx.tenantId, check: 'PENDING' },
            data: { checkAttempts: { increment: 1 }, nextCheckAt },
        });
        return r.count;
    }

    /** The check's answer, written once, only while the file is still PENDING. */
    static async finishCheck(
        db: PrismaTx,
        ctx: Ctx,
        id: string,
        data: { check: Exclude<FileCheck, 'PENDING'>; storageKey: string; sha256: string; contentType: string; checkEngine: string; checkedAt: Date },
    ): Promise<number> {
        const r = await db.storedFile.updateMany({
            where: { id, tenantId: ctx.tenantId, check: 'PENDING' },
            data: { ...data, nextCheckAt: null },
        });
        if (r.count > 0) recordNotice(db, ctx.tenantId, ...fileNotices([id]));
        return r.count;
    }

    static async createAttachment(
        db: PrismaTx,
        ctx: Ctx,
        data: FileParentColumns & { storedFileId: string; createdByUserId: string; packUnderlaysJson?: Prisma.InputJsonObject },
    ): Promise<{ id: string }> {
        const row = await db.attachment.create({ data: { tenantId: ctx.tenantId, ...data }, select: { id: true } });
        recordNotice(db, ctx.tenantId, ...parentNotices([data]));
        return row;
    }

    static async attachmentsOfFile(db: PrismaTx, ctx: Ctx, storedFileId: string): Promise<Array<{ id: string; parent: AttachmentParent }>> {
        return db.attachment.findMany({
            where: { tenantId: ctx.tenantId, storedFileId },
            select: { id: true, parent: true },
            orderBy: { id: 'asc' },
            take: FILE_SWEEP_PAGE,
        });
    }

    static async deleteAttachmentsOfFile(db: PrismaTx, ctx: Ctx, storedFileId: string): Promise<number> {
        const rows = await db.$queryRaw<Array<{ workItemId: string | null; pageId: string | null }>>`
            DELETE FROM "Attachment" WHERE "tenantId" = ${ctx.tenantId} AND "storedFileId" = ${storedFileId}
            RETURNING "workItemId", "pageId"`;
        recordNotice(db, ctx.tenantId, ...parentNotices(rows));
        return rows.length;
    }

    /** Delete one stored file no attachment names (the removal trigger records its objects). */
    static async deleteUnattachedFile(db: PrismaTx, ctx: Ctx, id: string): Promise<{ byteCount: bigint; check: FileCheck } | null> {
        const rows = await db.$queryRaw<Array<{ byteCount: bigint; check: FileCheck }>>`
            DELETE FROM "StoredFile" s
             WHERE s."tenantId" = ${ctx.tenantId} AND s."id" = ${id}
               AND NOT EXISTS (SELECT 1 FROM "Attachment" a WHERE a."tenantId" = s."tenantId" AND a."storedFileId" = s."id")
            RETURNING s."byteCount", s."check"`;
        return rows[0] ?? null;
    }

    // ─── Is the parent still there? (the claim) ─────────────────────
    // Each reads one row by its primary key in the system user's context:
    // the job runs for nobody, so visibility is not asked (the upload's
    // start asked it, 4.4b).

    static async workItemIsLive(db: PrismaTx, ctx: Ctx, id: string): Promise<boolean> {
        const row = await db.workItem.findFirst({ where: { id, tenantId: ctx.tenantId, deletedAt: null }, select: { id: true } });
        return row !== null;
    }

    static async pageIsLive(db: PrismaTx, ctx: Ctx, id: string): Promise<boolean> {
        const row = await db.page.findFirst({ where: { id, tenantId: ctx.tenantId, deletedAt: null }, select: { id: true } });
        return row !== null;
    }

    static async commentIsLive(db: PrismaTx, ctx: Ctx, id: string, parent: { workItemId: string | null; pageId: string | null }): Promise<boolean> {
        const row = await db.comment.findFirst({
            where: { id, tenantId: ctx.tenantId, deletedAt: null, workItemId: parent.workItemId, pageId: parent.pageId },
            select: { id: true },
        });
        return row !== null;
    }

    static async intakeRequestExists(db: PrismaTx, ctx: Ctx, id: string): Promise<boolean> {
        const row = await db.intakeRequest.findFirst({ where: { id, tenantId: ctx.tenantId }, select: { id: true } });
        return row !== null;
    }

    // ─── Attachments on items and comments (4.4b) ───────────────────

    /** An item's own live, listed attachments, oldest first, at most {@link ATTACHMENTS_PER_PARENT}. */
    static async listItemAttachments(db: PrismaTx, ctx: Ctx, workItemId: string): Promise<AttachmentReadRow[]> {
        return db.attachment.findMany({
            where: { tenantId: ctx.tenantId, workItemId, commentId: null, parent: 'WORK_ITEM', placement: 'LISTED', deletedAt: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: ATTACHMENTS_PER_PARENT,
            select: attachmentReadSelect,
        });
    }

    // ─── Attachments on intake requests (4.4d) ──────────────────────

    /**
     * An intake request's live files (decision 455: a verified sender's email
     * attachments, and the copies a merge brings), oldest first, at most
     * {@link ATTACHMENTS_PER_PARENT}, on `Attachment_tenantId_intakeRequestId_idx`.
     */
    static async listRequestAttachments(db: PrismaTx, ctx: Ctx, intakeRequestId: string): Promise<AttachmentReadRow[]> {
        return db.attachment.findMany({
            where: { tenantId: ctx.tenantId, intakeRequestId, parent: 'INTAKE_REQUEST', deletedAt: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: ATTACHMENTS_PER_PARENT,
            select: attachmentReadSelect,
        });
    }

    /** How many live files an intake request holds (the {@link ATTACHMENTS_PER_PARENT} cap). */
    static async countRequestAttachments(db: PrismaTx, ctx: Ctx, intakeRequestId: string): Promise<number> {
        return db.attachment.count({ where: { tenantId: ctx.tenantId, intakeRequestId, parent: 'INTAKE_REQUEST', deletedAt: null } });
    }

    /** A check result's live evidence files (4.5b), oldest first, at most `take`. */
    static async listCheckResultAttachments(db: PrismaTx, ctx: Ctx, checkResultId: string, take: number): Promise<AttachmentReadRow[]> {
        return db.attachment.findMany({
            where: { tenantId: ctx.tenantId, checkResultId, parent: 'CHECK_RESULT', deletedAt: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take,
            select: attachmentReadSelect,
        });
    }

    /** The check results a stored file is evidence of (4.5b): the check's follow-up rings a section that became ready. */
    static async checkResultsOfFile(db: PrismaTx, ctx: Ctx, storedFileId: string): Promise<string[]> {
        const rows = await db.attachment.findMany({
            where: { tenantId: ctx.tenantId, storedFileId, parent: 'CHECK_RESULT', deletedAt: null, checkResultId: { not: null } },
            select: { checkResultId: true },
            take: FILE_SWEEP_PAGE,
        });
        return rows.map((r) => r.checkResultId).filter((id): id is string => id !== null);
    }

    /** The live attachments of one page of an item's comments: one read by `commentId IN` (each comment holds at most {@link COMMENT_UPLOADS_MAX}). */
    static async listCommentAttachments(db: PrismaTx, ctx: Ctx, workItemId: string, commentIds: readonly string[]): Promise<AttachmentReadRow[]> {
        if (commentIds.length === 0) return [];
        return db.attachment.findMany({
            where: { tenantId: ctx.tenantId, workItemId, commentId: { in: [...commentIds] }, placement: 'LISTED', deletedAt: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: commentIds.length * COMMENT_UPLOADS_MAX,
            select: attachmentReadSelect,
        });
    }

    /** How many live, listed attachments the item holds, and uploads on their way to it (the {@link ATTACHMENTS_PER_PARENT} cap). */
    static async countItemAttachments(db: PrismaTx, ctx: Ctx, workItemId: string, now: Date): Promise<number> {
        const [attached, inFlight] = await Promise.all([
            db.attachment.count({ where: { tenantId: ctx.tenantId, workItemId, commentId: null, parent: 'WORK_ITEM', placement: 'LISTED', deletedAt: null } }),
            db.fileUpload.count({
                where: { tenantId: ctx.tenantId, workItemId, parent: 'WORK_ITEM', storedFileId: null, failure: null, expiresAt: { gt: now } },
            }),
        ]);
        return attached + inFlight;
    }

    /**
     * The list's paperclip (owner decision 517): for one page of items, how
     * many live, listed files each holds of its own (never a comment's), in
     * one grouped read by `workItemId IN` on
     * `Attachment_tenantId_workItemId_createdAt_idx`, after the page was read.
     * An item with none is absent from the map.
     */
    static async countListedByItems(db: PrismaTx, ctx: Ctx, workItemIds: readonly string[]): Promise<Map<string, number>> {
        if (workItemIds.length === 0) return new Map();
        const groups = await db.attachment.groupBy({
            by: ['workItemId'],
            where: {
                tenantId: ctx.tenantId,
                workItemId: { in: [...workItemIds] },
                commentId: null,
                parent: 'WORK_ITEM',
                placement: 'LISTED',
                deletedAt: null,
            },
            _count: { _all: true },
        });
        const out = new Map<string, number>();
        for (const g of groups) if (g.workItemId !== null) out.set(g.workItemId, g._count._all);
        return out;
    }

    /** One live attachment with its file, for a read; the caller checks the parent. */
    /** A completed checklist record's live PDF (4.5c), on `Attachment_tenantId_checklistRecordId_idx`. */
    static async recordPdf(db: PrismaTx, ctx: Ctx, recordId: string): Promise<AttachmentReadRow | null> {
        return db.attachment.findFirst({
            where: { tenantId: ctx.tenantId, checklistRecordId: recordId, parent: 'CHECKLIST_RECORD', placement: 'GENERATED', deletedAt: null },
            select: attachmentReadSelect,
        });
    }

    static async findAttachment(db: PrismaTx, ctx: Ctx, id: string): Promise<AttachmentReadRow | null> {
        return db.attachment.findFirst({ where: { id, tenantId: ctx.tenantId, deletedAt: null }, select: attachmentReadSelect });
    }

    /** Lock one live attachment `FOR UPDATE`; `null` when it is gone. */
    static async lockAttachment(db: PrismaTx, ctx: Ctx, id: string): Promise<{ id: string } | null> {
        const rows = await db.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "Attachment" WHERE "tenantId" = ${ctx.tenantId} AND "id" = ${id} AND "deletedAt" IS NULL FOR UPDATE`;
        return rows[0] ?? null;
    }

    /** A person's removal: soft, a group of its own (`Attachment_deletion_group`), purged after `ATTACHMENT_PURGE_DAYS` (rule 11). */
    static async softDeleteAttachment(db: PrismaTx, ctx: Ctx, id: string, parent: { workItemId: string | null; pageId: string | null }, now: Date): Promise<number> {
        const r = await db.attachment.updateMany({ where: { id, tenantId: ctx.tenantId, deletedAt: null }, data: { deletedAt: now, deletionId: randomUUID() } });
        if (r.count > 0) recordNotice(db, ctx.tenantId, ...parentNotices([parent]));
        return r.count;
    }

    // ─── Attachments on pages and page comments (4.4c) ──────────────

    /**
     * A page's own live files, listed and embedded, oldest first: at most
     * {@link ATTACHMENTS_PER_PARENT} listed and {@link EMBEDDED_PER_PAGE}
     * embedded (the caps of each), on `Attachment_tenantId_pageId_placement_idx`.
     */
    static async listPageFiles(db: PrismaTx, ctx: Ctx, pageId: string): Promise<AttachmentReadRow[]> {
        const where = { tenantId: ctx.tenantId, pageId, commentId: null, parent: 'PAGE' as const, deletedAt: null };
        const [listed, embedded] = await Promise.all([
            db.attachment.findMany({ where: { ...where, placement: 'LISTED' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: ATTACHMENTS_PER_PARENT, select: attachmentReadSelect }),
            db.attachment.findMany({ where: { ...where, placement: 'EMBEDDED' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: EMBEDDED_PER_PAGE, select: attachmentReadSelect }),
        ]);
        return [...listed, ...embedded];
    }

    /** The stored files of the given ids (a comment's drafts, read after their lock). At most {@link COMMENT_UPLOADS_MAX}. */
    static async filesByIds(db: PrismaTx, ctx: Ctx, ids: readonly string[]): Promise<StoredFileRow[]> {
        if (ids.length === 0) return [];
        return db.storedFile.findMany({ where: { tenantId: ctx.tenantId, id: { in: [...ids].slice(0, COMMENT_UPLOADS_MAX) } }, take: COMMENT_UPLOADS_MAX, select: storedFileSelect });
    }

    /** The live attachments of one read of a page's comments: one read by `commentId IN`. */
    static async listPageCommentAttachments(db: PrismaTx, ctx: Ctx, pageId: string, commentIds: readonly string[]): Promise<AttachmentReadRow[]> {
        if (commentIds.length === 0) return [];
        return db.attachment.findMany({
            where: { tenantId: ctx.tenantId, pageId, commentId: { in: [...commentIds] }, parent: 'COMMENT', placement: 'LISTED', deletedAt: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: commentIds.length * COMMENT_UPLOADS_MAX,
            select: attachmentReadSelect,
        });
    }

    /**
     * How many live attachments of one placement the page holds of its own,
     * and uploads on their way to it (the caps: {@link ATTACHMENTS_PER_PARENT}
     * listed, {@link EMBEDDED_PER_PAGE} embedded).
     */
    static async countPageAttachments(db: PrismaTx, ctx: Ctx, pageId: string, placement: AttachmentPlacement, now: Date): Promise<number> {
        const [attached, inFlight] = await Promise.all([
            db.attachment.count({ where: { tenantId: ctx.tenantId, pageId, commentId: null, parent: 'PAGE', placement, deletedAt: null } }),
            db.fileUpload.count({ where: { tenantId: ctx.tenantId, pageId, parent: 'PAGE', placement, storedFileId: null, failure: null, expiresAt: { gt: now } } }),
        ]);
        return attached + inFlight;
    }

    /**
     * The ids of a page's live EMBEDDED attachments (4.4c): the only ids an
     * image node of the page, or an asset record of the canvas, may name.
     * Read by the store path before it projects. At most {@link EMBEDDED_PER_PAGE}.
     */
    static async embeddedIdsOfPage(db: PrismaTx, ctx: Ctx, pageId: string): Promise<string[]> {
        const rows = await db.attachment.findMany({
            where: { tenantId: ctx.tenantId, pageId, commentId: null, parent: 'PAGE', placement: 'EMBEDDED', deletedAt: null },
            orderBy: { id: 'asc' },
            take: EMBEDDED_PER_PAGE,
            select: { id: true },
        });
        return rows.map((r) => r.id);
    }

    // ─── An electrical design's pack PDF (4.6g) ─────────────────────

    /**
     * The pack's datasheets: a page's live LISTED files with what the PDF
     * says of each (name, byte count, SHA-256 once hashed, check). One past
     * {@link ATTACHMENTS_PER_PARENT}, so a reader can say more are attached.
     */
    static async pagePackFiles(db: PrismaTx, ctx: Ctx, pageId: string) {
        return db.attachment.findMany({
            where: { tenantId: ctx.tenantId, pageId, commentId: null, parent: 'PAGE', placement: 'LISTED', deletedAt: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: ATTACHMENTS_PER_PARENT + 1,
            select: { id: true, storedFile: { select: { fileName: true, byteCount: true, sha256: true, check: true, allowedAt: true } } },
        });
    }

    /** A page's live GENERATED attachment, its pack PDF (at most one, `Attachment_one_live_generated_per_page`); `null` when none. */
    static async livePagePdf(db: PrismaTx, ctx: Ctx, pageId: string): Promise<(AttachmentReadRow & { packUnderlaysJson: Prisma.JsonValue }) | null> {
        return db.attachment.findFirst({
            where: { tenantId: ctx.tenantId, pageId, commentId: null, parent: 'PAGE', placement: 'GENERATED', deletedAt: null },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { ...attachmentReadSelect, packUnderlaysJson: true },
        });
    }

    /**
     * The files of a canvas's underlays (owner decision 593): the page's own
     * live EMBEDDED attachments among `attachmentIds`, by primary key, with
     * what the pack asks of each (its name, its original's SHA-256, its check,
     * an allowance, its preview copy and the provider that wrote it). At most
     * {@link EMBEDDED_PER_PAGE}; an id that is not such an attachment of this
     * page is not answered.
     */
    static async pageUnderlayFiles(db: PrismaTx, ctx: Ctx, pageId: string, attachmentIds: readonly string[]) {
        const ids = [...new Set(attachmentIds)].slice(0, EMBEDDED_PER_PAGE);
        if (ids.length === 0) return [];
        return db.attachment.findMany({
            where: { tenantId: ctx.tenantId, id: { in: ids }, pageId, commentId: null, parent: 'PAGE', placement: 'EMBEDDED', deletedAt: null },
            orderBy: { id: 'asc' },
            take: EMBEDDED_PER_PAGE,
            select: { id: true, storedFile: { select: { id: true, fileName: true, sha256: true, check: true, allowedAt: true, previewKey: true, provider: true } } },
        });
    }

    /**
     * Serialise the filing of one page's pack PDF (4.6g): a transaction-scoped
     * advisory lock on the page, taken before the live PDF is read and
     * replaced, so two runs for one page never both insert one.
     */
    static async lockPagePdf(db: PrismaTx, ctx: Ctx, pageId: string): Promise<void> {
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`page-pdf:${ctx.tenantId}:${pageId}`}))`;
    }

    /** A page comment's delete takes its attachments with it, under one group. */
    static async softDeletePageCommentAttachments(db: PrismaTx, ctx: Ctx, pageId: string, commentIds: readonly string[], now: Date, deletionId: string): Promise<number> {
        if (commentIds.length === 0) return 0;
        const r = await db.attachment.updateMany({
            where: { tenantId: ctx.tenantId, pageId, commentId: { in: [...commentIds] }, deletedAt: null },
            data: { deletedAt: now, deletionId },
        });
        if (r.count > 0) recordNotice(db, ctx.tenantId, ...pageFileNotices([pageId]));
        return r.count;
    }

    /** {@link lockCommentDrafts} for a comment being written on a page. */
    static async lockPageCommentDrafts(db: PrismaTx, ctx: Pick<RequestContext, 'tenantId' | 'userId'>, pageId: string, ids: readonly string[]): Promise<string[]> {
        if (ids.length === 0) return [];
        const rows = await db.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "FileUpload"
             WHERE "tenantId" = ${ctx.tenantId} AND "id" = ANY(${[...ids]}::text[])
               AND "parent" = 'COMMENT' AND "commentId" IS NULL AND "pageId" = ${pageId}
               AND "uploadedByUserId" = ${ctx.userId}
               AND "completedAt" IS NOT NULL AND "storedFileId" IS NOT NULL
               AND ("failure" IS NULL OR "failure" IN ('QUARANTINED', 'UNCHECKED'))
             ORDER BY "id"
             FOR UPDATE`;
        return rows.map((r) => r.id);
    }

    /** {@link countCommentDrafts} for a page. */
    static async countPageCommentDrafts(db: PrismaTx, ctx: Pick<RequestContext, 'tenantId' | 'userId'>, pageId: string, now: Date): Promise<number> {
        return db.fileUpload.count({
            where: { tenantId: ctx.tenantId, pageId, parent: 'COMMENT', commentId: null, uploadedByUserId: ctx.userId, failure: null, expiresAt: { gt: now } },
        });
    }

    // ─── "Allow this file" and the re-check (4.4c; decisions 462 and 520) ──

    /** Lock one stored file `FOR UPDATE` (after the usage row when bytes move); `null` when it is gone. */
    static async lockFile(db: PrismaTx, ctx: Ctx, id: string): Promise<StoredFileRow | null> {
        const rows = await db.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "StoredFile" WHERE "tenantId" = ${ctx.tenantId} AND "id" = ${id} FOR UPDATE`;
        if (!rows[0]) return null;
        return db.storedFile.findFirst({ where: { id, tenantId: ctx.tenantId }, select: storedFileSelect });
    }

    /**
     * The allowance, written once: only while the file is held and not yet
     * allowed, with the key's one move from held/ to files/ (the trigger
     * `stored_file_write_once` admits exactly this).
     */
    static async allowFile(
        db: PrismaTx,
        ctx: Ctx,
        id: string,
        data: { allowedAt: Date; allowedByUserId: string; allowReason: string; fromKey: string; toKey: string },
    ): Promise<number> {
        const r = await db.storedFile.updateMany({
            where: { id, tenantId: ctx.tenantId, check: { in: ['QUARANTINED', 'UNCHECKED'] }, allowedAt: null, storageKey: data.fromKey },
            data: { allowedAt: data.allowedAt, allowedByUserId: data.allowedByUserId, allowReason: data.allowReason, storageKey: data.toKey },
        });
        if (r.count > 0) recordNotice(db, ctx.tenantId, ...fileNotices([id]));
        return r.count;
    }

    /**
     * A re-check's answer (decision 462): only for a held file that is not
     * allowed and whose check is still the one the run read. CLEAN moves the
     * key to files/ and stamps the time; QUARANTINED (from UNCHECKED) keeps
     * the key and the time, so a re-check never postpones a held file's
     * removal.
     */
    static async finishRecheck(
        db: PrismaTx,
        ctx: Ctx,
        id: string,
        from: { check: 'QUARANTINED' | 'UNCHECKED'; storageKey: string },
        to: { check: 'CLEAN'; storageKey: string; checkEngine: string; checkedAt: Date } | { check: 'QUARANTINED'; checkEngine: string },
    ): Promise<number> {
        const r = await db.storedFile.updateMany({
            where: { id, tenantId: ctx.tenantId, check: from.check, allowedAt: null, storageKey: from.storageKey },
            data: to,
        });
        if (r.count > 0) recordNotice(db, ctx.tenantId, ...fileNotices([id]));
        return r.count;
    }

    /** A clean re-check clears the held mark of the file's uploads. */
    static async clearUploadsHeld(db: PrismaTx, ctx: Ctx, storedFileId: string): Promise<void> {
        await db.fileUpload.updateMany({ where: { tenantId: ctx.tenantId, storedFileId, failure: { in: ['QUARANTINED', 'UNCHECKED'] } }, data: { failure: null } });
    }

    /** A comment's delete takes its attachments with it, under one group (the attachment purge then removes them). */
    static async softDeleteCommentAttachments(db: PrismaTx, ctx: Ctx, workItemId: string, commentId: string, now: Date, deletionId: string): Promise<number> {
        const r = await db.attachment.updateMany({
            where: { tenantId: ctx.tenantId, workItemId, commentId, deletedAt: null },
            data: { deletedAt: now, deletionId },
        });
        if (r.count > 0) recordNotice(db, ctx.tenantId, ...itemPartNotices('attachments', [workItemId]));
        return r.count;
    }

    /**
     * Lock the caller's own finished, unbound uploads for a comment being
     * written on this item (the ids the request names), in id order; a held
     * one qualifies (the comment shows it held). The ones that do not qualify
     * are not returned, and the caller refuses the post.
     */
    static async lockCommentDrafts(db: PrismaTx, ctx: Pick<RequestContext, 'tenantId' | 'userId'>, workItemId: string, ids: readonly string[]): Promise<string[]> {
        if (ids.length === 0) return [];
        const rows = await db.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "FileUpload"
             WHERE "tenantId" = ${ctx.tenantId} AND "id" = ANY(${[...ids]}::text[])
               AND "parent" = 'COMMENT' AND "commentId" IS NULL AND "workItemId" = ${workItemId}
               AND "uploadedByUserId" = ${ctx.userId}
               AND "completedAt" IS NOT NULL AND "storedFileId" IS NOT NULL
               AND ("failure" IS NULL OR "failure" IN ('QUARANTINED', 'UNCHECKED'))
             ORDER BY "id"
             FOR UPDATE`;
        return rows.map((r) => r.id);
    }

    /** The caller's unbound comment drafts on an item still on their way (the {@link COMMENT_UPLOADS_MAX} cap). */
    static async countCommentDrafts(db: PrismaTx, ctx: Pick<RequestContext, 'tenantId' | 'userId'>, workItemId: string, now: Date): Promise<number> {
        return db.fileUpload.count({
            where: { tenantId: ctx.tenantId, workItemId, parent: 'COMMENT', commentId: null, uploadedByUserId: ctx.userId, failure: null, expiresAt: { gt: now } },
        });
    }

    /** Name the comment on its locked draft uploads. */
    static async bindCommentDrafts(db: PrismaTx, ctx: Ctx, ids: readonly string[], commentId: string): Promise<number> {
        if (ids.length === 0) return 0;
        const r = await db.fileUpload.updateMany({ where: { tenantId: ctx.tenantId, id: { in: [...ids] }, commentId: null }, data: { commentId } });
        return r.count;
    }

    /** The uploads (bound or not) of the given ids, read after their lock. */
    static async uploadsByIds(db: PrismaTx, ctx: Ctx, ids: readonly string[]): Promise<FileUploadRow[]> {
        if (ids.length === 0) return [];
        return db.fileUpload.findMany({ where: { tenantId: ctx.tenantId, id: { in: [...ids] } }, orderBy: { id: 'asc' }, take: ids.length, select: uploadSelect });
    }

    /** Mark a claimed or bound upload finished (tus `onUploadFinish`). */
    static async completeUpload(db: PrismaTx, ctx: Ctx, id: string, now: Date): Promise<number> {
        const r = await db.fileUpload.updateMany({ where: { id, tenantId: ctx.tenantId, completedAt: null, failure: null }, data: { completedAt: now } });
        return r.count;
    }

    /** The thumbnail's key, or `null` (none yet, or the file is gone). */
    static async thumbnailKeyOf(db: PrismaTx, ctx: Ctx, id: string): Promise<string | null> {
        const row = await db.storedFile.findFirst({ where: { id, tenantId: ctx.tenantId }, select: { thumbnailKey: true } });
        return row?.thumbnailKey ?? null;
    }

    /** The derived copies of an available image (the `file-thumbnail` job). */
    static async setDerived(
        db: PrismaTx,
        ctx: Ctx,
        id: string,
        data: { thumbnailKey: string; previewKey: string; imageWidth: number; imageHeight: number },
    ): Promise<number> {
        const r = await db.storedFile.updateMany({ where: { id, tenantId: ctx.tenantId, check: 'CLEAN', thumbnailKey: null }, data });
        if (r.count > 0) recordNotice(db, ctx.tenantId, ...fileNotices([id]));
        return r.count;
    }

    /**
     * What a check's follow-up needs (4.4b): the file's uploader and detected
     * type, the items its attachments name and the item a draft names, and
     * the workspace's slug for the links. Ids only, never the name.
     */
    static async checkFollowUp(
        db: PrismaTx,
        ctx: Ctx,
        storedFileId: string,
    ): Promise<{
        uploadedByUserId: string;
        contentType: string | null;
        workItemIds: string[];
        pageIds: string[];
        /** A checklist record's PDF (4.5c): the record it is filed for. */
        checklistRecordIds: string[];
        /** An intake request's email file (4.4d): the requests it is on. */
        intakeRequestIds: string[];
        tenantSlug: string | null;
    } | null> {
        const file = await db.storedFile.findFirst({ where: { id: storedFileId, tenantId: ctx.tenantId }, select: { uploadedByUserId: true, contentType: true } });
        if (!file) return null;
        const [attachments, uploads, tenant] = await Promise.all([
            db.attachment.findMany({ where: { tenantId: ctx.tenantId, storedFileId, deletedAt: null }, select: { workItemId: true, pageId: true, checklistRecordId: true, intakeRequestId: true }, take: FILE_SWEEP_PAGE }),
            db.fileUpload.findMany({ where: { tenantId: ctx.tenantId, storedFileId }, select: { workItemId: true, pageId: true }, take: FILE_SWEEP_PAGE }),
            db.tenant.findFirst({ where: { id: ctx.tenantId }, select: { slug: true } }),
        ]);
        const workItemIds = [...new Set([...attachments, ...uploads].map((r) => r.workItemId).filter((id): id is string => id !== null))];
        const pageIds = [...new Set([...attachments, ...uploads].map((r) => r.pageId).filter((id): id is string => id !== null))];
        const checklistRecordIds = [...new Set(attachments.map((r) => r.checklistRecordId).filter((id): id is string => id !== null))];
        const intakeRequestIds = [...new Set(attachments.map((r) => r.intakeRequestId).filter((id): id is string => id !== null))];
        return { uploadedByUserId: file.uploadedByUserId, contentType: file.contentType, workItemIds, pageIds, checklistRecordIds, intakeRequestIds, tenantSlug: tenant?.slug ?? null };
    }

    // ─── The upload expiry (file-upload-expiry) ─────────────────────

    /**
     * One page of uploads past their 24 hours that nothing will finish: not
     * finished, or finished as a comment's draft never bound, or released as
     * lost. Locked in id order. A finished, bound upload is the check's.
     */
    static async lockExpiredUploadsPage(db: PrismaTx, ctx: Ctx, now: Date): Promise<FileUploadRow[]> {
        const locked = await db.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "FileUpload"
             WHERE "tenantId" = ${ctx.tenantId} AND "expiresAt" <= ${now} AND "failure" IS NULL
               AND ("completedAt" IS NULL OR "storedFileId" IS NULL OR ("parent" = 'COMMENT' AND "commentId" IS NULL))
             ORDER BY "id"
             LIMIT ${FILE_SWEEP_PAGE}
             FOR UPDATE`;
        return FileRepository.uploadsByIds(db, ctx, locked.map((r) => r.id));
    }

    /** Delete ended uploads (their reservations returned by the caller). */
    static async deleteUploads(db: PrismaTx, ctx: Ctx, ids: readonly string[]): Promise<number> {
        if (ids.length === 0) return 0;
        const r = await db.fileUpload.deleteMany({ where: { tenantId: ctx.tenantId, id: { in: [...ids] } } });
        return r.count;
    }

    /** The workspaces holding uploads past their time (the expiry's population, read under `cross-tenant-sweep`). */
    static async workspacesWithExpiredUploads(db: PrismaTx, now: Date): Promise<string[]> {
        const rows = await db.$queryRaw<Array<{ tenantId: string }>>`
            SELECT DISTINCT "tenantId" FROM "FileUpload" WHERE "expiresAt" <= ${now} AND "failure" IS NULL LIMIT 10000`;
        return rows.map((r) => r.tenantId);
    }

    // ─── The purge (attachment-purge) ───────────────────────────────

    /** Held files nobody allowed, checked before `before` (decisions 462 and 463: removed after 30 days). */
    static async heldFilesBefore(db: PrismaTx, ctx: Ctx, before: Date): Promise<string[]> {
        const rows = await db.storedFile.findMany({
            where: { tenantId: ctx.tenantId, check: { in: ['QUARANTINED', 'UNCHECKED'] }, allowedAt: null, checkedAt: { lt: before } },
            select: { id: true },
            orderBy: { id: 'asc' },
            take: FILE_SWEEP_PAGE,
        });
        return rows.map((r) => r.id);
    }

    /**
     * Hard-delete every attachment of the given held files (one page). A held
     * attachment shows on its item as held, so its items hear of it (4.4b).
     */
    static async deleteAttachmentsOfFiles(db: PrismaTx, ctx: Ctx, storedFileIds: string[]): Promise<number> {
        if (storedFileIds.length === 0) return 0;
        const rows = await db.$queryRaw<Array<{ workItemId: string | null }>>`
            DELETE FROM "Attachment" WHERE "tenantId" = ${ctx.tenantId} AND "storedFileId" = ANY(${storedFileIds}::text[])
            RETURNING "workItemId"`;
        recordNotice(db, ctx.tenantId, ...itemPartNotices('attachments', rows.map((r) => r.workItemId)));
        return rows.length;
    }

    /** One page of attachments soft-deleted before `before`, locked in id order, then deleted. */
    static async purgeDeletedAttachmentsPage(db: PrismaTx, ctx: Ctx, before: Date): Promise<number> {
        const locked = await db.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "Attachment"
             WHERE "tenantId" = ${ctx.tenantId} AND "deletedAt" < ${before}
             ORDER BY "id"
             LIMIT ${FILE_SWEEP_PAGE}
             FOR UPDATE`;
        if (locked.length === 0) return 0;
        const r = await db.attachment.deleteMany({ where: { tenantId: ctx.tenantId, id: { in: locked.map((x) => x.id) } } });
        return r.count;
    }

    /**
     * One page of stored files no attachment names, locked in id order. Taken
     * after `lockUsage`, so a check's promotion (which locks usage first) and
     * the purge never wait on each other in the other order.
     *
     * Owner decision 550: the page is found on the indexes alone, then only its
     * rows are read and locked. The inner read is a merge anti join of the
     * workspace's file ids (`StoredFile_id_tenantId_key`) against the ids its
     * attachments name (`Attachment_tenantId_storedFileId_idx`), both index
     * only, so a workspace whose files are all attached costs a few hundred
     * index pages, not a heap read and a probe per file (4.4a's walk locked as
     * it went, so it read every attached file's row: 14,077 buffers on the 10k
     * seed). `FOR UPDATE` needs each row it locks, so it sits outside, on the
     * page's ids by primary key. The rows, their order and the page are the
     * walk's: the first `FILE_SWEEP_PAGE` unattached files by id. A file another
     * purge deleted between the two reads is skipped, so a page may come back
     * short; the purge stops only on an empty one, and the next night continues.
     */
    static async lockUnattachedFilesPage(db: PrismaTx, ctx: Ctx): Promise<string[]> {
        const rows = await db.$queryRaw<Array<{ id: string }>>`
            SELECT s."id" FROM "StoredFile" s
             WHERE s."tenantId" = ${ctx.tenantId}
               AND s."id" = ANY (ARRAY(
                   SELECT f."id" FROM "StoredFile" f
                    WHERE f."tenantId" = ${ctx.tenantId}
                      AND NOT EXISTS (SELECT 1 FROM "Attachment" a WHERE a."tenantId" = f."tenantId" AND a."storedFileId" = f."id")
                      -- A comment's draft upload (4.4b) names its file before the
                      -- comment exists; the upload's expiry removes it, not the purge.
                      AND NOT EXISTS (SELECT 1 FROM "FileUpload" u
                                       WHERE u."tenantId" = f."tenantId" AND u."storedFileId" = f."id"
                                         AND u."parent" = 'COMMENT' AND u."commentId" IS NULL AND u."failure" IS NULL)
                    ORDER BY f."id"
                    LIMIT ${FILE_SWEEP_PAGE}))
             ORDER BY s."id"
             FOR UPDATE`;
        return rows.map((r) => r.id);
    }

    /** Delete the locked unattached files; returns each deleted file's bytes and check, for the counter. */
    static async deleteUnattachedFiles(db: PrismaTx, ctx: Ctx, ids: string[]): Promise<Array<{ byteCount: bigint; check: FileCheck }>> {
        if (ids.length === 0) return [];
        return db.$queryRaw<Array<{ byteCount: bigint; check: FileCheck }>>`
            DELETE FROM "StoredFile" s
             WHERE s."tenantId" = ${ctx.tenantId} AND s."id" = ANY(${ids}::text[])
               AND NOT EXISTS (SELECT 1 FROM "Attachment" a WHERE a."tenantId" = s."tenantId" AND a."storedFileId" = s."id")
            RETURNING s."byteCount", s."check"`;
    }

    // ─── The removal queue (file-removal) ───────────────────────────

    static async removalPage(db: PrismaTx, ctx: Ctx): Promise<RemovalRow[]> {
        return db.storedFileRemoval.findMany({
            where: { tenantId: ctx.tenantId },
            select: { id: true, tenantId: true, storageKey: true, provider: true },
            orderBy: { id: 'asc' },
            take: FILE_REMOVAL_PAGE,
        });
    }

    static async deleteRemovals(db: PrismaTx, ids: bigint[]): Promise<number> {
        if (ids.length === 0) return 0;
        const r = await db.storedFileRemoval.deleteMany({ where: { id: { in: ids } } });
        return r.count;
    }

    // ─── Cross-workspace sweeps (under a named bypass; ids only) ────

    /** Workspaces with removal rows, split by whether the workspace is still live. */
    static async workspacesWithRemovals(db: PrismaTx): Promise<{ live: string[]; gone: string[] }> {
        const rows = await db.$queryRaw<Array<{ tenantId: string; live: boolean }>>`
            SELECT r."tenantId", (t."id" IS NOT NULL AND t."deletedAt" IS NULL) AS "live"
              FROM (SELECT DISTINCT "tenantId" FROM "StoredFileRemoval") r
              LEFT JOIN "Tenant" t ON t."id" = r."tenantId"
             ORDER BY r."tenantId"
             LIMIT 10000`;
        return { live: rows.filter((r) => r.live).map((r) => r.tenantId), gone: rows.filter((r) => !r.live).map((r) => r.tenantId) };
    }

    /** A page of removal rows of workspaces that are gone (any workspace). */
    static async orphanRemovalPage(db: PrismaTx, tenantIds: string[]): Promise<RemovalRow[]> {
        if (tenantIds.length === 0) return [];
        return db.storedFileRemoval.findMany({
            where: { tenantId: { in: tenantIds } },
            select: { id: true, tenantId: true, storageKey: true, provider: true },
            orderBy: { id: 'asc' },
            take: FILE_REMOVAL_PAGE,
        });
    }

    /** Live workspaces holding stored files or soft-deleted attachments (the purge's population). */
    static async workspacesWithFiles(db: PrismaTx, tenantId?: string): Promise<string[]> {
        const rows = await db.$queryRaw<Array<{ tenantId: string }>>`
            SELECT DISTINCT s."tenantId" FROM "StoredFile" s
              JOIN "Tenant" t ON t."id" = s."tenantId" AND t."deletedAt" IS NULL
             WHERE (${tenantId ?? null}::text IS NULL OR s."tenantId" = ${tenantId ?? null}::text)
             ORDER BY s."tenantId"
             LIMIT 10000`;
        return rows.map((r) => r.tenantId);
    }

    /**
     * The sweep's work, in live workspaces: uploads finished before
     * `unclaimedBefore` that no check claimed and that have not expired, and
     * PENDING files whose next attempt (or a lapsed lease) is due.
     */
    static async checksDue(db: PrismaTx, now: Date, unclaimedBefore: Date): Promise<Array<{ tenantId: string; uploadId: string }>> {
        return db.$queryRaw<Array<{ tenantId: string; uploadId: string }>>`
            (SELECT u."tenantId", u."id" AS "uploadId"
               FROM "FileUpload" u
               JOIN "Tenant" t ON t."id" = u."tenantId" AND t."deletedAt" IS NULL
              WHERE u."completedAt" < ${unclaimedBefore} AND u."storedFileId" IS NULL AND u."failure" IS NULL AND u."expiresAt" > ${now}
              ORDER BY u."completedAt"
              LIMIT ${FILE_SWEEP_PAGE})
            UNION ALL
            (SELECT s."tenantId", u."id" AS "uploadId"
               FROM "StoredFile" s
               JOIN "Tenant" t ON t."id" = s."tenantId" AND t."deletedAt" IS NULL
               JOIN LATERAL (SELECT x."id" FROM "FileUpload" x WHERE x."tenantId" = s."tenantId" AND x."storedFileId" = s."id" ORDER BY x."id" LIMIT 1) u ON true
              WHERE s."check" = 'PENDING' AND s."nextCheckAt" <= ${now}
              ORDER BY s."nextCheckAt"
              LIMIT ${FILE_SWEEP_PAGE})`;
    }
}
