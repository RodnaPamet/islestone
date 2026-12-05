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
import type { AttachmentParent, AttachmentPlacement, FileCheck, FileUploadFailure, Prisma, StorageProvider } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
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
        return r.count;
    }

    static async createAttachment(
        db: PrismaTx,
        ctx: Ctx,
        data: FileParentColumns & { storedFileId: string; createdByUserId: string },
    ): Promise<{ id: string }> {
        return db.attachment.create({ data: { tenantId: ctx.tenantId, ...data }, select: { id: true } });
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
        const r = await db.attachment.deleteMany({ where: { tenantId: ctx.tenantId, storedFileId } });
        return r.count;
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

    /** Hard-delete every attachment of the given held files (one page). */
    static async deleteAttachmentsOfFiles(db: PrismaTx, ctx: Ctx, storedFileIds: string[]): Promise<number> {
        if (storedFileIds.length === 0) return 0;
        const r = await db.attachment.deleteMany({ where: { tenantId: ctx.tenantId, storedFileId: { in: storedFileIds } } });
        return r.count;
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
     */
    static async lockUnattachedFilesPage(db: PrismaTx, ctx: Ctx): Promise<string[]> {
        const rows = await db.$queryRaw<Array<{ id: string }>>`
            SELECT s."id" FROM "StoredFile" s
             WHERE s."tenantId" = ${ctx.tenantId}
               AND NOT EXISTS (SELECT 1 FROM "Attachment" a WHERE a."tenantId" = s."tenantId" AND a."storedFileId" = s."id")
             ORDER BY s."id"
             LIMIT ${FILE_SWEEP_PAGE}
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
