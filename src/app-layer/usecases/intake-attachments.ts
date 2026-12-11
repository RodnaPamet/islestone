/**
 * Attachments on intake requests (sub-phase 4.4d; docs/porting/maps/4.4.md,
 * "Attachments on items, comments and pages", "Intake (4.4d; decision 455)";
 * ADR 0017; owner decisions 455 and 456; docs/files.md, "Intake requests
 * (4.4d)").
 *
 * An inbound email's attachments become files of its request (or of the
 * request a follow-up adds to) only when every one of these holds:
 *
 *   - the sender was VERIFIED (`IntakeSenderCheck`, decision 123's reading of
 *     the configured server's `Authentication-Results`; a look-alike address
 *     is never VERIFIED), which only the raw message can say;
 *   - a store is configured, and the workspace keeps new attachments
 *     (`TenantFileSettings.attachmentsOn`) and intake email's
 *     (`intakeEmailAttachments`, decision 455);
 *   - at most {@link INTAKE_EMAIL_FILES_MAX} a message, the first in the
 *     message's order that are not empty and are within the workspace's
 *     per-file limit; the request holds at most `ATTACHMENTS_PER_PARENT`;
 *   - the workspace's total has room (the reservation, under the usage row's
 *     lock, as every upload's).
 *
 * Every other attachment is counted in `attachmentsDropped`, as before 4.4d.
 *
 * The bytes are decoded from the raw message the job already holds (at most
 * `RAW_EMAIL_MAX_BYTES`) and written to the staging volume BEFORE the
 * request's transaction ({@link stageEmailAttachments}); inside it each kept
 * file is reserved, moved under its upload's id, made a PENDING file and
 * bound to the request ({@link attachEmailFilesInTx}, through 4.4b's one bind
 * path); after the commit the file check is queued for each, as for any
 * upload, and anything not kept is deleted ({@link finishEmailFiles}). The
 * uploader is the workspace's system user: nobody attached the file.
 *
 * Accept and merge copy the request's files ({@link copyRequestAttachmentsInTx}):
 * new `Attachment` rows naming the same `StoredFile`, in the deciding
 * transaction, through the same bind path, so a copy on an item is found by
 * its name (decision 452) and a copy on a request is not. The usage counter
 * counts each stored file once.
 *
 * Reading (decision 456): `intake.view` and the request's visibility, for
 * the list and for the bytes ({@link intakeFileReads}). Nobody removes a
 * request's file by hand: it goes with the request's purge.
 *
 * Audit entries and logs name ids and byte counts, never a name.
 *
 * Written fresh for Islestone.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { IntakeSenderCheck } from '@prisma/client';

import { enqueue } from '../jobs/queue';
import { assertCanReadIntake } from '../policies/intake.policies';
import { visibleProjects } from '../policies/project-visibility';
import { FileRepository, type AttachmentReadRow, type FileParentColumns } from '../repositories/FileRepository';
import { IntakeRepository } from '../repositories/IntakeRepository';
import type { RequestContext } from '../types';
import { attachmentDataOf, namesOf, type FileReadScope } from './attachment';
import { bindUploadInTx, makePendingFileInTx, parentColumnsOf } from './attachment-bind';
import { tryReserveUploadInTx } from './file-upload';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext } from '@/lib/db-context';
import { notFound } from '@/lib/errors/types';
import { ATTACHMENTS_PER_PARENT, type IntakeRequestAttachmentsData } from '@/lib/files/attachments';
import { fileCeilings, stagedUploadPath, uploadStagingRoot } from '@/lib/files/config';
import { effectiveLimits } from '@/lib/files/limits';
import { decodeAttachmentPart, type AttachmentPart } from '@/lib/intake/email/mime';
import { logger } from '@/lib/observability/logger';
import { configuredStorageName, type StorageProviderName } from '@/lib/storage';
import { isTenantSystemUserId } from '@/lib/tenant-system-user';

/** At most this many files are kept from one email (decision 455). */
export const INTAKE_EMAIL_FILES_MAX = 10;
/** The name a part that names none is stored under. */
export const UNNAMED_ATTACHMENT = 'attachment';

/** Why an email's files were not kept at all; `null` when some may be. */
export type EmailFilesOff = 'NOT_VERIFIED' | 'NO_STORE' | 'SWITCH_OFF' | 'NONE_SENT' | null;

export interface StagedEmailFile {
    /** The decoded bytes' temporary file in the staging directory; `null` once moved under its upload's id. */
    temp: string | null;
    name: string;
    byteCount: bigint;
}

export interface StagedEmailFiles {
    storageName: StorageProviderName | null;
    off: EmailFilesOff;
    files: StagedEmailFile[];
    /** The staged files moved under an upload's id in the transaction: removed again when it fails. */
    moved: string[];
}

export interface KeptEmailFile {
    uploadId: string;
    attachmentId: string;
    byteCount: number;
}

export const NO_EMAIL_FILES: StagedEmailFiles = { storageName: null, off: 'NONE_SENT', files: [], moved: [] };

async function removeQuietly(file: string): Promise<void> {
    await unlink(file).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') logger.warn('intake email: a staged file was not deleted', { component: 'intake-email', code: err.code });
    });
}

/**
 * Before the request's transaction: which of the email's parts may be kept,
 * decoded and written to the staging directory. Reads the workspace's file
 * settings in a read of its own; writes no row.
 */
export async function stageEmailAttachments(
    ctx: RequestContext,
    content: { senderCheck: IntakeSenderCheck; fromAddress: string | null; attachmentParts: readonly AttachmentPart[] },
): Promise<StagedEmailFiles> {
    if (content.attachmentParts.length === 0) return NO_EMAIL_FILES;
    if (content.senderCheck !== 'VERIFIED' || content.fromAddress === null) return { ...NO_EMAIL_FILES, off: 'NOT_VERIFIED' };
    const storageName = configuredStorageName();
    if (!storageName) return { ...NO_EMAIL_FILES, off: 'NO_STORE' };
    const settings = await runInTenantContext(ctx, (db) => FileRepository.getSettings(db, ctx));
    if (settings && (!settings.attachmentsOn || !settings.intakeEmailAttachments)) return { ...NO_EMAIL_FILES, off: 'SWITCH_OFF' };
    const limits = effectiveLimits(fileCeilings(), settings);

    const staged: StagedEmailFiles = { storageName, off: null, files: [], moved: [] };
    try {
        for (const part of content.attachmentParts) {
            if (staged.files.length >= INTAKE_EMAIL_FILES_MAX) break;
            const bytes = decodeAttachmentPart(part);
            if (bytes.byteLength === 0 || BigInt(bytes.byteLength) > limits.maxFileBytes) continue;
            if (staged.files.length === 0) await mkdir(uploadStagingRoot(), { recursive: true, mode: 0o700 });
            const temp = path.join(uploadStagingRoot(), `intake-email-${randomUUID()}.part`);
            await writeFile(temp, bytes, { mode: 0o600 });
            staged.files.push({ temp, name: part.name ?? UNNAMED_ATTACHMENT, byteCount: BigInt(bytes.byteLength) });
        }
    } catch (err) {
        await discardEmailFiles(staged);
        throw err;
    }
    return staged;
}

/**
 * Inside the request's transaction: reserve each staged file, move it under
 * its upload's id, make its PENDING file and bind it to the request. A file
 * the workspace's total or the request's cap leaves no room for is not kept.
 */
export async function attachEmailFilesInTx(db: PrismaTx, ctx: RequestContext, intakeRequestId: string, staged: StagedEmailFiles, now: Date = new Date()): Promise<KeptEmailFile[]> {
    const storageName = staged.storageName;
    if (!storageName || staged.files.length === 0) return [];
    let room = ATTACHMENTS_PER_PARENT - (await FileRepository.countRequestAttachments(db, ctx, intakeRequestId));
    const kept: KeptEmailFile[] = [];
    for (const file of staged.files) {
        if (room <= 0 || file.temp === null) continue;
        // guardrail-allow: n+1 — at most INTAKE_EMAIL_FILES_MAX reservations, each under the usage row's lock.
        const reserved = await tryReserveUploadInTx(
            db,
            ctx,
            {
                parent: 'INTAKE_REQUEST',
                workItemId: null,
                commentId: null,
                pageId: null,
                intakeRequestId,
                placement: 'LISTED',
                fileName: file.name,
                byteCount: file.byteCount,
                completed: true,
            },
            now,
        );
        if (!reserved.ok) continue;
        const target = stagedUploadPath(reserved.upload.id);
        await rename(file.temp, target);
        staged.moved.push(target);
        file.temp = null;
        const pending = await makePendingFileInTx(db, ctx, reserved.upload, storageName, now);
        if (!pending) throw new Error('intake email: the new upload could not be claimed');
        const bound = await bindUploadInTx(db, ctx, {
            storedFileId: pending.id,
            createdByUserId: reserved.upload.uploadedByUserId,
            fileName: reserved.upload.fileName,
            parent: parentColumnsOf(reserved.upload),
            fileCheck: pending.check,
            byteCount: pending.byteCount,
        });
        kept.push({ uploadId: reserved.upload.id, attachmentId: bound.id, byteCount: Number(file.byteCount) });
        room--;
    }
    return kept;
}

/** Every staged byte deleted: the files not moved, and those moved by a transaction that did not commit. */
export async function discardEmailFiles(staged: StagedEmailFiles): Promise<void> {
    for (const file of staged.files) if (file.temp) await removeQuietly(file.temp);
    for (const moved of staged.moved) await removeQuietly(moved);
}

/** After the commit: the check queued for each kept file, the files not kept deleted. */
export async function finishEmailFiles(ctx: RequestContext, staged: StagedEmailFiles, kept: readonly KeptEmailFile[]): Promise<void> {
    for (const file of staged.files) if (file.temp) await removeQuietly(file.temp);
    for (const k of kept) {
        // A failed enqueue is the check sweep's to heal: the file is PENDING and due.
        await enqueue('file-check', { tenantId: ctx.tenantId, uploadId: k.uploadId }).catch((err: unknown) => {
            logger.warn('intake email: file check not queued; the sweep will take it', { component: 'intake-email', uploadId: k.uploadId, error: err instanceof Error ? err.name : 'unknown' });
        });
    }
}

// ─── Copies on accept and merge ──────────────────────────────────────────

export type CopyTarget = { workItemId: string } | { intakeRequestId: string };

function copyParent(target: CopyTarget): FileParentColumns {
    return 'workItemId' in target
        ? { parent: 'WORK_ITEM', workItemId: target.workItemId, commentId: null, pageId: null, intakeRequestId: null, placement: 'LISTED' }
        : { parent: 'INTAKE_REQUEST', workItemId: null, commentId: null, pageId: null, intakeRequestId: target.intakeRequestId, placement: 'LISTED' };
}

/**
 * Copy a request's live files onto the item it becomes (accept) or the item
 * or request it is merged into: new attachments naming the same stored files,
 * attributed to the person deciding, in the caller's transaction. The usage
 * row is locked first, as every path that deletes a file locks it, so a file
 * the check refuses meanwhile is either not copied or removed with its
 * copies. The target's cap of `ATTACHMENTS_PER_PARENT` holds: what has no
 * room is not copied, and counted.
 */
export async function copyRequestAttachmentsInTx(
    db: PrismaTx,
    ctx: RequestContext,
    intakeRequestId: string,
    target: CopyTarget,
    now: Date = new Date(),
): Promise<{ copied: number; notCopied: number }> {
    if ((await FileRepository.countRequestAttachments(db, ctx, intakeRequestId)) === 0) return { copied: 0, notCopied: 0 };
    await FileRepository.lockUsage(db, ctx);
    const rows = await FileRepository.listRequestAttachments(db, ctx, intakeRequestId);
    const held =
        'workItemId' in target
            ? await FileRepository.countItemAttachments(db, ctx, target.workItemId, now)
            : await FileRepository.countRequestAttachments(db, ctx, target.intakeRequestId);
    const room = Math.max(0, ATTACHMENTS_PER_PARENT - held);
    const parent = copyParent(target);
    let copied = 0;
    for (const row of rows.slice(0, room)) {
        // guardrail-allow: n+1 — one bind per file, at most ATTACHMENTS_PER_PARENT, as a comment's drafts are bound.
        await bindUploadInTx(db, ctx, {
            storedFileId: row.storedFile.id,
            createdByUserId: ctx.userId,
            fileName: row.storedFile.fileName,
            parent,
            fileCheck: row.storedFile.check,
            byteCount: row.storedFile.byteCount,
        });
        copied++;
    }
    return { copied, notCopied: rows.length - copied };
}

// ─── Reading ─────────────────────────────────────────────────────────────

/** Who attached a request's file: nobody for an email's own (the system user), the person for a merge's copy. */
function requestAttachmentData(ctx: RequestContext, row: AttachmentReadRow, names: ReadonlyMap<string, string | null>) {
    const data = attachmentDataOf(ctx, row, names, false);
    // "Allow this file" and the re-check are offered where the file is copied (an item), not on a request.
    return { ...data, createdBy: isTenantSystemUserId(row.createdByUserId) ? null : data.createdBy, allowable: false, recheckable: false };
}

/** `GET /intake/requests/:requestId/attachments` (`intake.view`): the request's files with their check's state. */
export async function listIntakeRequestAttachments(ctx: RequestContext, intakeRequestId: string): Promise<IntakeRequestAttachmentsData> {
    assertCanReadIntake(ctx);
    return runInTenantContext(ctx, async (db) => {
        const request = await IntakeRepository.getRequest(db, ctx, await visibleProjects(ctx, db), intakeRequestId);
        if (!request) throw notFound('Request not found');
        const rows = await FileRepository.listRequestAttachments(db, ctx, intakeRequestId);
        const names = await namesOf(db, ctx, rows.filter((r) => !isTenantSystemUserId(r.createdByUserId)));
        return { attachments: rows.map((r) => requestAttachmentData(ctx, r, names)) };
    });
}

/**
 * The read scope of a request's files (`GET /intake/requests/:requestId/files/:attachmentId`
 * and its token route): the request visible to a reader of intake, and the
 * attachment that request's own; 404 for anything else.
 */
export function intakeFileReads(intakeRequestId: string): FileReadScope {
    return {
        assertRead: assertCanReadIntake,
        async load(db, ctx, attachmentId) {
            const request = await IntakeRepository.getRequest(db, ctx, await visibleProjects(ctx, db), intakeRequestId);
            if (!request) throw notFound('File not found');
            const row = await FileRepository.findAttachment(db, ctx, attachmentId);
            if (!row || row.parent !== 'INTAKE_REQUEST' || row.intakeRequestId !== intakeRequestId) throw notFound('File not found');
            return row;
        },
        contentPath: (row) => `/intake/requests/${encodeURIComponent(intakeRequestId)}/files/${encodeURIComponent(row.id)}/content`,
    };
}
