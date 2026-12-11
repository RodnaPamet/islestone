/**
 * Uploads, attachments and file reads on items and comments (sub-phase 4.4b;
 * docs/porting/maps/4.4.md, "The upload path (4.4b)", "Downloads and
 * previews", "Attachments on items, comments and pages" and "Keys and who
 * sees what"; ADR 0017; owner decisions 450 to 460).
 *
 *   - {@link startUpload}: a tus creation. The parent decides who may attach
 *     (`work_items.edit` for an item, `work_items.comment` for a comment's
 *     draft); the store, the scanner and the workspace's switch must be on;
 *     at most {@link ATTACHMENTS_PER_PARENT} on an item, in-flight uploads
 *     counted; the bytes reserved on the workspace's counter
 *     (`reserveUploadInTx`). PAGE and INTAKE_REQUEST are 4.4c's.
 *   - {@link finishUpload}: tus `onUploadFinish`. The upload is marked
 *     finished, its pending file made and, unless it is a comment's draft,
 *     bound as an attachment with its name's vector (`attachment-bind.ts`),
 *     in one transaction; `file-check` is enqueued after the commit.
 *   - {@link listWorkItemAttachments}, {@link removeAttachment} and
 *     {@link removeCommentAttachment}: the item detail's section and the
 *     comments' files. A removal is soft (purged after
 *     `ATTACHMENT_PURGE_DAYS`); its name's vector goes in the same
 *     transaction.
 *   - {@link readAttachmentFile}: `GET /files/:id?as=`. The attachment's
 *     parent decides who reads it; only an available file's bytes are ever
 *     served (`assertServable`), a download through a signed URL (S3) or the
 *     app's short-lived token route (local), a preview or thumbnail streamed
 *     by the app from its derived copy (an image) or the original (a PDF).
 *
 * Written fresh for Islestone.
 */
import type { Readable } from 'node:stream';

import { enqueue } from '../jobs/queue';
import { logEvent } from '../events/audit';
import { mayAllowFiles, mayAttachToItem, mayCommentOnWorkItems, mayRemoveCommentAttachment } from '../policies/attachment.policies';
import { mayReadChecklists, mayRecordChecklists } from '../policies/checklist.policies';
import { assertCanReadPages } from '../policies/page.policies';
import { visibleProjects } from '../policies/project-visibility';
import { assertCanCommentOnWorkItems, assertCanEditWorkItems, assertCanReadWorkItems, mayEditWorkItems } from '../policies/work-item.policies';
import { ChecklistRecordRepository } from '../repositories/ChecklistRecordRepository';
import { FileRepository, type AttachmentReadRow, type FileParentColumns, type FileUploadRow } from '../repositories/FileRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { SearchVectorRepository } from '../repositories/SearchVectorRepository';
import { CommentRepository } from '../repositories/WorkItemRepository';
import type { RequestContext } from '../types';
import { bindUploadInTx, isCommentDraft, makePendingFileInTx, parentColumnsOf } from './attachment-bind';
import { reserveUploadInTx } from './file-upload';
import { removeStagedUpload } from './file-upload-expiry';
import { loadVisibleItem, loadWritableItem } from './work-item-shared';
import { appendAuditEntryOrQueue } from '@/lib/audit';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext } from '@/lib/db-context';
import { AppError, badRequest, ConflictError, forbidden, notFound } from '@/lib/errors/types';
import {
    ATTACHMENTS_PER_PARENT,
    COMMENT_UPLOADS_MAX,
    previewKindOf,
    type AttachmentData,
    type FileReadAs,
    type WorkItemAttachmentsData,
} from '@/lib/files/attachments';
import { ATTACHMENTS_PER_CHECK_RESULT } from '@/lib/checklists/record-types';
import { createDownloadToken, downloadTokenRefusal } from '@/lib/files/download-token';
import { release } from '@/lib/files/limits';
import { scannerAnswers } from '@/lib/files/scanner-health';
import { assertServable, servableRefusal } from '@/lib/files/servable';
import { logger } from '@/lib/observability/logger';
import { configuredStorageName, getStorageByName } from '@/lib/storage';

/**
 * Which routes an upload is reached through: the work items' (`/uploads`,
 * 4.4b) or one page's (`/pages/:pageId/uploads`, 4.4c).
 */
export type UploadSurface = { kind: 'items' } | { kind: 'page'; pageId: string };
export const ITEM_UPLOADS: UploadSurface = { kind: 'items' };

/** The parents `POST /uploads` takes (a page's go through `startPageUpload`, 4.4c; an intake request's files come only by email, 4.4d). */
export const UPLOAD_PARENTS = ['WORK_ITEM', 'COMMENT'] as const;
export type UploadParent = (typeof UPLOAD_PARENTS)[number];
/** Evidence of a check result (4.5b): an upload names the result, never an item. */
export const EVIDENCE_UPLOAD_PARENT = 'CHECK_RESULT' as const;

export type StartUploadInput =
    | { parent: UploadParent; workItemId: string; fileName: string; byteCount: bigint }
    | { parent: typeof EVIDENCE_UPLOAD_PARENT; checkResultId: string; fileName: string; byteCount: bigint };

export function storageOff(): AppError {
    return new AppError('File storage is not set up on this deployment.', 'SERVICE_UNAVAILABLE', 503, true, { reason: 'FILE_STORAGE_OFF' });
}

export function checksUnavailable(): AppError {
    return new AppError('Files cannot be checked for malware right now. Try again in a few minutes.', 'SERVICE_UNAVAILABLE', 503, true, {
        reason: 'FILE_CHECKS_UNAVAILABLE',
    });
}

export function tooMany(limit: number): ConflictError {
    return new ConflictError(`At most ${limit} files can be attached here.`, { reason: 'TOO_MANY_ATTACHMENTS', limit });
}

/**
 * A refusal decided here, after the route's key admitted the caller: the same
 * hash-chained `AUTHZ_DENIED` entry a `requirePermission` denial writes (in a
 * transaction of its own, so the request's rollback keeps it), then 403.
 */
export async function refuseFileWrite(ctx: RequestContext, entity: string, entityId: string, reason: string, message: string): Promise<never> {
    await appendAuditEntryOrQueue({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        actorType: ctx.apiKeyId ? 'API_KEY' : 'USER',
        entity,
        entityId,
        action: 'AUTHZ_DENIED',
        details: 'File write refused',
        detailsJson: { category: 'access', event: 'authz_denied', reason, role: ctx.role },
        requestId: ctx.requestId,
        metadataJson: { role: ctx.role },
    });
    throw forbidden(message);
}

/** The parent columns of a new upload on an item or as a comment's draft. */
function uploadParentColumns(input: StartUploadInput): FileParentColumns {
    return {
        parent: input.parent,
        workItemId: input.parent === 'CHECK_RESULT' ? null : input.workItemId,
        checkResultId: input.parent === 'CHECK_RESULT' ? input.checkResultId : null,
        commentId: null,
        pageId: null,
        intakeRequestId: null,
        placement: 'LISTED',
    };
}

/**
 * A tus creation (`POST /uploads`): the checks, then the reservation and the
 * row in one transaction. Returns the row, whose id is the tus upload id.
 */
/**
 * The result an evidence file is for, its record's row locked: 404 when
 * the caller cannot see its project, 409 with the record's own reason
 * when it takes no file any more (4.5b; the trigger
 * `check_result_attachment_frozen` holds the same rule).
 */
export async function assertEvidenceTarget(db: PrismaTx, ctx: RequestContext, checkResultId: string) {
    const target = await ChecklistRecordRepository.lockEvidenceTarget(db, ctx, checkResultId);
    const v = await visibleProjects(ctx, db);
    if (!target || !target.projectLive || (v.kind !== 'ALL' && !v.projectIds.includes(target.projectId))) throw notFound('Check result not found');
    if (target.status === 'COMPLETED') throw new ConflictError('The checklist record is completed.', { reason: 'RECORD_COMPLETED' });
    if (target.status === 'CANCELLED') throw new ConflictError('The checklist record is cancelled.', { reason: 'RECORD_CANCELLED' });
    if (target.projectArchived) throw new ConflictError('The project is archived; unarchive it to change its checklist records.', { reason: 'PROJECT_ARCHIVED' });
    if (target.removed) throw notFound('Check result not found');
    if (target.signed) throw new ConflictError('This section is signed off; its results and evidence no longer change.', { reason: 'SECTION_SIGNED' });
    if (target.waiting) throw new ConflictError('An earlier section waits for its sign-off.', { reason: 'SECTION_NOT_OPEN' });
    return target;
}

export async function startUpload(ctx: RequestContext, input: StartUploadInput, now: Date = new Date()): Promise<FileUploadRow> {
    assertCanReadWorkItems(ctx);
    if (input.parent === 'CHECK_RESULT') {
        // Evidence (4.5b; owner decision 539): the record's own write key, asked here past the route's.
        if (!mayRecordChecklists(ctx)) await refuseFileWrite(ctx, 'CheckResult', input.checkResultId, 'EVIDENCE_NEEDS_RECORD', 'You cannot attach files here.');
    } else if (input.parent === 'WORK_ITEM' ? !mayEditWorkItems(ctx) : !mayCommentOnWorkItems(ctx)) {
        await refuseFileWrite(ctx, 'WorkItem', input.workItemId, input.parent === 'WORK_ITEM' ? 'ATTACH_NEEDS_EDIT' : 'ATTACH_NEEDS_COMMENT', 'You cannot attach files here.');
    }
    if (input.byteCount <= BigInt(0)) throw badRequest('An empty file cannot be attached.', { reason: 'FILE_EMPTY' });
    if (!configuredStorageName()) throw storageOff();
    if (!(await scannerAnswers())) throw checksUnavailable();

    const row = await runInTenantContext(ctx, async (db) => {
        const settings = await FileRepository.getSettings(db, ctx);
        if (settings && !settings.attachmentsOn) {
            throw new ConflictError('Attachments are turned off in this workspace.', { reason: 'ATTACHMENTS_OFF' });
        }
        if (input.parent === 'CHECK_RESULT') {
            await assertEvidenceTarget(db, ctx, input.checkResultId);
            if ((await ChecklistRecordRepository.countEvidence(db, ctx, input.checkResultId, now)) >= ATTACHMENTS_PER_CHECK_RESULT) throw tooMany(ATTACHMENTS_PER_CHECK_RESULT);
        } else {
        await loadWritableItem(db, ctx, await visibleProjects(ctx, db), input.workItemId);
        if (input.parent === 'WORK_ITEM') {
            if ((await FileRepository.countItemAttachments(db, ctx, input.workItemId, now)) >= ATTACHMENTS_PER_PARENT) throw tooMany(ATTACHMENTS_PER_PARENT);
        } else if ((await FileRepository.countCommentDrafts(db, ctx, input.workItemId, now)) >= COMMENT_UPLOADS_MAX) {
            throw tooMany(COMMENT_UPLOADS_MAX);
        }
        }
        const upload = await reserveUploadInTx(db, ctx, { ...uploadParentColumns(input), fileName: input.fileName, byteCount: input.byteCount, completed: false }, now);
        await logEvent(db, ctx, {
            action: 'FILE_UPLOAD_STARTED',
            entityType: 'FileUpload',
            entityId: upload.id,
            details: 'An upload was started',
            detailsJson: { category: 'entity_lifecycle', entityName: 'FileUpload', operation: 'created' },
            metadata: {
                parent: input.parent,
                ...(input.parent === 'CHECK_RESULT' ? { checkResultId: input.checkResultId } : { workItemId: input.workItemId }),
                byteCount: Number(input.byteCount),
            },
        });
        return upload;
    });
    return row;
}

/**
 * The caller's own live upload (tus `HEAD`, `PATCH`, `DELETE`): anyone
 * else's, an expired one or a refused one is the same 404.
 */
export async function assertOwnUpload(ctx: RequestContext, uploadId: string, now: Date = new Date(), surface: UploadSurface = ITEM_UPLOADS): Promise<FileUploadRow> {
    if (surface.kind === 'items') assertCanReadWorkItems(ctx);
    else assertCanReadPages(ctx);
    const upload = await runInTenantContext(ctx, (db) => FileRepository.findUpload(db, ctx, uploadId));
    if (!upload || upload.uploadedByUserId !== ctx.userId || upload.expiresAt <= now || (upload.failure !== null && upload.storedFileId === null)) {
        throw notFound('Upload not found');
    }
    // An upload is reached only through its own parent's routes (4.4c): an
    // item's under the work-item keys, a page's under the pages keys.
    // Evidence of a check result (4.5b; owner decision 539) goes through the items' route and names no item.
    if (surface.kind === 'items' ? upload.workItemId === null && upload.checkResultId === null : upload.pageId !== surface.pageId) throw notFound('Upload not found');
    return upload;
}

/**
 * tus `onUploadFinish`: the last byte has arrived. The upload is finished, its
 * pending file made and bound (a draft waits for its comment), then the check
 * is enqueued. A parent gone meanwhile is the check's to refuse
 * (`PARENT_GONE`), which returns the reservation.
 */
export async function finishUpload(ctx: RequestContext, uploadId: string, now: Date = new Date()): Promise<{ uploadId: string; attachmentId: string | null }> {
    const storageName = configuredStorageName();
    if (!storageName) throw storageOff();
    const outcome = await runInTenantContext(ctx, async (db) => {
        const upload = await FileRepository.lockUpload(db, ctx, uploadId);
        if (!upload || upload.uploadedByUserId !== ctx.userId) throw notFound('Upload not found');
        if (upload.completedAt === null) await FileRepository.completeUpload(db, ctx, upload.id, now);
        if (upload.storedFileId !== null || upload.failure !== null) return { attachmentId: null };
        if (upload.parent === 'CHECK_RESULT') {
            // Evidence (4.5b): bound only while its result still takes a file. A
            // result frozen meanwhile ends the upload as its parent being gone,
            // as the file check does, instead of meeting the trigger.
            const target = upload.checkResultId ? await ChecklistRecordRepository.lockEvidenceTarget(db, ctx, upload.checkResultId) : null;
            if (!target?.writable) {
                const usage = await FileRepository.lockUsage(db, ctx);
                await FileRepository.setUsage(db, ctx, release(usage, upload.byteCount));
                await FileRepository.failUpload(db, ctx, upload.id, 'PARENT_GONE');
                return { attachmentId: null, gone: true };
            }
            ChecklistRecordRepository.touched(db, ctx, { id: target.recordId, projectId: target.projectId, version: target.version });
        }
        const file = await makePendingFileInTx(db, ctx, { ...upload, completedAt: upload.completedAt ?? now }, storageName, now);
        if (!file) return { attachmentId: null };
        if (isCommentDraft(upload)) return { attachmentId: null };
        const bound = await bindUploadInTx(db, ctx, {
            storedFileId: file.id,
            createdByUserId: upload.uploadedByUserId,
            fileName: upload.fileName,
            parent: parentColumnsOf(upload),
            fileCheck: file.check,
            byteCount: file.byteCount,
        });
        return { attachmentId: bound.id };
    });
    if ('gone' in outcome && outcome.gone) {
        await removeStagedUpload(uploadId);
        return { uploadId, attachmentId: null };
    }
    await enqueue('file-check', { tenantId: ctx.tenantId, uploadId });
    return { uploadId, attachmentId: outcome.attachmentId };
}

/**
 * tus `DELETE`: the person stops an unfinished upload. Its reservation comes
 * back and the row goes; a finished one is the check's and is not stopped.
 */
export async function cancelUpload(ctx: RequestContext, uploadId: string, now: Date = new Date(), surface: UploadSurface = ITEM_UPLOADS): Promise<{ cancelled: boolean }> {
    await assertOwnUpload(ctx, uploadId, now, surface);
    const outcome = await runInTenantContext(ctx, async (db) => {
        const usage = await FileRepository.lockUsage(db, ctx);
        const upload = await FileRepository.lockUpload(db, ctx, uploadId);
        if (!upload || upload.completedAt !== null || upload.storedFileId !== null) return { cancelled: false };
        await FileRepository.setUsage(db, ctx, release(usage, upload.byteCount));
        await FileRepository.deleteUploads(db, ctx, [upload.id]);
        await logEvent(db, ctx, {
            action: 'FILE_UPLOAD_CANCELLED',
            entityType: 'FileUpload',
            entityId: upload.id,
            details: 'An upload was stopped',
            detailsJson: { category: 'entity_lifecycle', entityName: 'FileUpload', operation: 'deleted' },
            metadata: { parent: upload.parent, byteCount: Number(upload.byteCount) },
        });
        return { cancelled: true };
    });
    if (outcome.cancelled) await removeStagedUpload(uploadId);
    return outcome;
}

// ─── What an attachment shows ────────────────────────────────────────────

function heldOf(check: AttachmentReadRow['storedFile']['check']): AttachmentData['held'] {
    if (check === 'QUARANTINED') return 'quarantined';
    if (check === 'UNCHECKED') return 'unchecked';
    return null;
}

/**
 * One attachment as the routes answer it; `removable` is asked by the caller.
 * A held file offers "Allow this file" to a caller {@link mayAllowFiles}
 * admits and a re-check to a person who sees it; an allowed one is download
 * only (no preview is ever made of a file that was not found clean).
 */
export function attachmentDataOf(ctx: RequestContext, row: AttachmentReadRow, names: ReadonlyMap<string, string | null>, removable: boolean): AttachmentData {
    const file = row.storedFile;
    const refusal = servableRefusal(file);
    const state: AttachmentData['state'] = refusal === null ? 'available' : refusal === 'FILE_CHECKING' ? 'checking' : 'held';
    const contentType = file.check === 'PENDING' ? null : file.contentType;
    return {
        id: row.id,
        fileName: file.fileName,
        byteCount: Number(file.byteCount),
        contentType,
        state,
        held: state === 'held' ? heldOf(file.check) : null,
        preview: state === 'available' && file.check === 'CLEAN' ? previewKindOf(contentType) : null,
        thumbnail: state === 'available' && file.thumbnailKey !== null,
        imageWidth: file.imageWidth,
        imageHeight: file.imageHeight,
        createdAt: row.createdAt.toISOString(),
        createdBy: row.createdByUserId ? { id: row.createdByUserId, name: names.get(row.createdByUserId) ?? null } : null,
        commentId: row.commentId,
        removable,
        allowed: file.check !== 'CLEAN' && file.allowedAt !== null,
        allowable: state === 'held' && mayAllowFiles(ctx),
        recheckable: state === 'held' && !ctx.apiKeyId,
    };
}

export async function namesOf(db: PrismaTx, ctx: RequestContext, rows: readonly AttachmentReadRow[]): Promise<Map<string, string | null>> {
    const ids = [...new Set(rows.map((r) => r.createdByUserId).filter((id): id is string => id !== null))];
    const parties = await MembershipRepository.partiesOf(db, ctx, ids);
    return new Map(parties.map((p) => [p.userId, p.name]));
}

/** `GET /work-items/:id/attachments`: the item's own files, and whether the caller may attach. */
export async function listWorkItemAttachments(ctx: RequestContext, workItemId: string): Promise<WorkItemAttachmentsData> {
    assertCanReadWorkItems(ctx);
    return runInTenantContext(ctx, async (db) => {
        const item = await loadVisibleItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        const rows = await FileRepository.listItemAttachments(db, ctx, workItemId);
        const names = await namesOf(db, ctx, rows);
        const remove = mayAttachToItem(ctx, item);
        // Offered only where a start could succeed: a store configured and the workspace's switch on.
        const settings = await FileRepository.getSettings(db, ctx);
        const open = configuredStorageName() !== null && (settings?.attachmentsOn ?? true);
        const attachToComment = open && mayCommentOnWorkItems(ctx) && item.project.archivedAt === null;
        return { attachments: rows.map((r) => attachmentDataOf(ctx, r, names, remove)), viewer: { attach: open && remove, attachToComment } };
    });
}

/**
 * The files of a page of an item's comments, by comment (`listComments`);
 * each removable by the comment's author while the comment may be edited.
 */
export async function commentAttachmentsInTx(
    db: PrismaTx,
    ctx: RequestContext,
    item: { id: string; answerCommentId: string | null; project: { archivedAt: Date | null } },
    comments: ReadonlyArray<{ id: string; authorUserId: string }>,
): Promise<Map<string, AttachmentData[]>> {
    const rows = await FileRepository.listCommentAttachments(db, ctx, item.id, comments.map((c) => c.id));
    const out = new Map<string, AttachmentData[]>();
    if (rows.length === 0) return out;
    const names = await namesOf(db, ctx, rows);
    const byId = new Map(comments.map((c) => [c.id, c]));
    for (const row of rows) {
        const comment = row.commentId ? byId.get(row.commentId) : undefined;
        if (!comment) continue;
        const data = attachmentDataOf(ctx, row, names, mayRemoveCommentAttachment(ctx, comment, item));
        out.set(comment.id, [...(out.get(comment.id) ?? []), data]);
    }
    return out;
}

/**
 * `addComment`'s binding: the drafts the request names become the new
 * comment's attachments, in its transaction. Every id must be the caller's
 * own finished, unbound draft on this item, or the post is refused whole.
 */
export async function bindCommentUploadsInTx(db: PrismaTx, ctx: RequestContext, workItemId: string, commentId: string, uploadIds: readonly string[]): Promise<string[]> {
    const wanted = [...new Set(uploadIds)];
    if (wanted.length === 0) return [];
    if (!mayCommentOnWorkItems(ctx)) throw forbidden('You cannot attach files to comments.');
    if (wanted.length > COMMENT_UPLOADS_MAX) throw tooMany(COMMENT_UPLOADS_MAX);
    const locked = await FileRepository.lockCommentDrafts(db, ctx, workItemId, wanted);
    if (locked.length !== wanted.length) {
        const missing = wanted.filter((id) => !locked.includes(id));
        throw badRequest('Some files are still uploading or are not yours to attach here.', { reason: 'UPLOADS_NOT_READY', uploadIds: missing });
    }
    const uploads = await FileRepository.uploadsByIds(db, ctx, locked);
    await FileRepository.bindCommentDrafts(db, ctx, locked, commentId);
    const files = new Map((await Promise.all(uploads.map((u) => (u.storedFileId ? FileRepository.findFile(db, ctx, u.storedFileId) : null)))).filter((f) => f !== null).map((f) => [f!.id, f!]));
    const ids: string[] = [];
    for (const upload of uploads) {
        const file = upload.storedFileId ? files.get(upload.storedFileId) : undefined;
        if (!file) continue;
        const bound = await bindUploadInTx(db, ctx, {
            storedFileId: file.id,
            createdByUserId: upload.uploadedByUserId,
            fileName: upload.fileName,
            parent: { ...parentColumnsOf(upload), commentId },
            fileCheck: file.check,
            byteCount: file.byteCount,
        });
        ids.push(bound.id);
    }
    return ids;
}

export async function removeLockedAttachmentInTx(db: PrismaTx, ctx: RequestContext, row: AttachmentReadRow, now: Date): Promise<void> {
    await FileRepository.softDeleteAttachment(db, ctx, row.id, row, now);
    // Evidence of a check result (4.5b) has no name vector: its names are not searched.
    if (row.parent !== 'CHECK_RESULT') {
        await SearchVectorRepository.removeForSource(db, ctx, { kind: 'attachmentName', attachmentId: row.id, workItemId: row.workItemId, pageId: row.pageId, commentId: row.commentId });
    }
    await logEvent(db, ctx, {
        action: 'ATTACHMENT_REMOVED',
        entityType: 'Attachment',
        entityId: row.id,
        details: 'An attachment was removed',
        detailsJson: { category: 'entity_lifecycle', entityName: 'Attachment', operation: 'deleted' },
        metadata: { parent: row.parent, workItemId: row.workItemId, pageId: row.pageId, commentId: row.commentId, ...(row.checkResultId ? { checkResultId: row.checkResultId } : {}), storedFileId: row.storedFile.id },
    });
}

/** `DELETE /work-items/:id/attachments/:attachmentId`: an item's own file (`work_items.edit`). */
export async function removeAttachment(ctx: RequestContext, workItemId: string, attachmentId: string, now: Date = new Date()): Promise<{ removed: true }> {
    assertCanEditWorkItems(ctx);
    return runInTenantContext(ctx, async (db) => {
        await loadWritableItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        if (!(await FileRepository.lockAttachment(db, ctx, attachmentId))) throw notFound('Attachment not found');
        const row = await FileRepository.findAttachment(db, ctx, attachmentId);
        if (!row || row.workItemId !== workItemId || row.commentId !== null || row.parent !== 'WORK_ITEM') throw notFound('Attachment not found');
        await removeLockedAttachmentInTx(db, ctx, row, now);
        return { removed: true as const };
    });
}

/**
 * `DELETE /work-items/:id/comments/:commentId/attachments/:attachmentId`: the
 * comment's author removes one of its files while the comment may be edited
 * (decision 53); a marked answer's are locked (decision 113).
 */
export async function removeCommentAttachment(
    ctx: RequestContext,
    workItemId: string,
    commentId: string,
    attachmentId: string,
    now: Date = new Date(),
): Promise<{ removed: true }> {
    assertCanCommentOnWorkItems(ctx);
    return runInTenantContext(ctx, async (db) => {
        const item = await loadWritableItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        const comment = await CommentRepository.get(db, ctx, workItemId, commentId);
        if (!comment) throw notFound('Comment not found');
        if (item.answerCommentId === commentId) {
            throw new ConflictError("This comment is the work item's answer. Clear the answer first, then change its files.", { reason: 'ANSWER_LOCKED' });
        }
        if (comment.authorUserId !== ctx.userId) {
            await refuseFileWrite(ctx, 'Comment', commentId, 'COMMENT_FILES_AUTHOR_ONLY', "Only the comment's author can remove its files.");
        }
        if (!(await FileRepository.lockAttachment(db, ctx, attachmentId))) throw notFound('Attachment not found');
        const row = await FileRepository.findAttachment(db, ctx, attachmentId);
        if (!row || row.workItemId !== workItemId || row.commentId !== commentId) throw notFound('Attachment not found');
        await removeLockedAttachmentInTx(db, ctx, row, now);
        return { removed: true as const };
    });
}

// ─── Reading a file ──────────────────────────────────────────────────────

export type FileRead =
    | { kind: 'redirect'; url: string }
    | { kind: 'stream'; body: Readable; contentType: string; byteCount: number | null; fileName: string; disposition: 'attachment' | 'inline' };

/** The content types the app streams inline (a preview or a thumbnail): never anything else. */
const INLINE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf']);

/**
 * Where a read comes from (4.4c): the work items' route, which serves the
 * listed files of items and their comments, or one page's, which serves that
 * page's listed and embedded files and its comments'. Each loads the row
 * under its parent's view rule (404 for anything the caller may not see) and
 * names its own token route for the local store.
 */
export interface FileReadScope {
    assertRead(ctx: RequestContext): void;
    load(db: PrismaTx, ctx: RequestContext, attachmentId: string): Promise<AttachmentReadRow>;
    contentPath(row: AttachmentReadRow): string;
}

/**
 * Read the attachment under its parent's view rule: an item's or an item
 * comment's file, a check result's evidence (4.5b) or a checklist record's
 * PDF (4.5c); 404 for anything the caller may not see.
 */
async function readableItemAttachment(db: PrismaTx, ctx: RequestContext, attachmentId: string): Promise<AttachmentReadRow> {
    const row = await FileRepository.findAttachment(db, ctx, attachmentId);
    if (row && row.parent === 'CHECK_RESULT') {
        // Evidence (4.5b): readers of checklists who see the record's project.
        if (!mayReadChecklists(ctx) || row.checkResultId === null) throw notFound('File not found');
        const target = await ChecklistRecordRepository.evidenceProjectOf(db, ctx, row.checkResultId);
        const v = await visibleProjects(ctx, db);
        if (!target || !target.projectLive || (v.kind !== 'ALL' && !v.projectIds.includes(target.projectId))) throw notFound('File not found');
        return row;
    }
    if (row && row.parent === 'CHECKLIST_RECORD') {
        // A completed checklist record's PDF (4.5c): readers of checklists who see the record's project.
        if (!mayReadChecklists(ctx) || row.checklistRecordId === null || row.placement !== 'GENERATED') throw notFound('File not found');
        const target = await ChecklistRecordRepository.recordProjectOf(db, ctx, row.checklistRecordId);
        const v = await visibleProjects(ctx, db);
        if (!target || !target.projectLive || (v.kind !== 'ALL' && !v.projectIds.includes(target.projectId))) throw notFound('File not found');
        return row;
    }
    if (!row || row.placement !== 'LISTED' || row.workItemId === null || (row.parent !== 'WORK_ITEM' && row.parent !== 'COMMENT')) {
        throw notFound('File not found');
    }
    await loadVisibleItem(db, ctx, await visibleProjects(ctx, db), row.workItemId);
    if (row.commentId !== null && !(await CommentRepository.get(db, ctx, row.workItemId, row.commentId))) throw notFound('File not found');
    return row;
}

export const ITEM_FILE_READS: FileReadScope = {
    assertRead: assertCanReadWorkItems,
    load: readableItemAttachment,
    contentPath: (row) => `/files/${encodeURIComponent(row.id)}/content`,
};

/**
 * `GET /files/:attachmentId?as=download|preview|thumbnail` and, for a page's
 * files, `GET /pages/:pageId/files/:attachmentId` (4.4c). Only an available
 * file is served (409 `FILE_CHECKING`, 403 `FILE_HELD`). A download is audited
 * `FILE_DOWNLOADED` here, once per request; the URL it answers lives
 * {@link SIGNED_DOWNLOAD_URL_TTL_SECONDS}. A file an Owner allowed is
 * downloaded only: it has no preview and no thumbnail.
 */
export async function readAttachmentFile(ctx: RequestContext, attachmentId: string, as: FileReadAs, now: Date = new Date(), scope: FileReadScope = ITEM_FILE_READS): Promise<FileRead> {
    scope.assertRead(ctx);
    const row = await runInTenantContext(ctx, (db) => scope.load(db, ctx, attachmentId));
    const file = row.storedFile;
    assertServable(file);
    const storage = getStorageByName(file.provider);

    if (as === 'download') {
        await runInTenantContext(ctx, (db) =>
            logEvent(db, ctx, {
                action: 'FILE_DOWNLOADED',
                entityType: 'Attachment',
                entityId: row.id,
                details: 'A file was downloaded',
                detailsJson: { category: 'access', event: 'file_downloaded' },
                metadata: {
                    storedFileId: file.id,
                    workItemId: row.workItemId,
                    pageId: row.pageId,
                    ...(row.intakeRequestId ? { intakeRequestId: row.intakeRequestId } : {}),
                    ...(file.check !== 'CLEAN' ? { allowed: true } : {}),
                },
            }),
        );
        const signed = await storage.createSignedDownloadUrl(file.storageKey, { downloadFilename: file.fileName, contentType: file.contentType ?? undefined });
        if (signed) return { kind: 'redirect', url: signed };
        const token = createDownloadToken({ tenantId: ctx.tenantId, attachmentId: row.id, userId: ctx.userId }, now);
        return { kind: 'redirect', url: `/api/t/${encodeURIComponent(ctx.tenantSlug ?? '')}${scope.contentPath(row)}?token=${encodeURIComponent(token)}` };
    }

    // Only a file found clean is ever shown inline.
    const kind = file.check === 'CLEAN' ? previewKindOf(file.contentType) : null;
    if (!kind) throw notFound('This file has no preview.');
    const key = kind === 'pdf' ? (as === 'preview' ? file.storageKey : null) : as === 'preview' ? file.previewKey : file.thumbnailKey;
    if (!key) {
        throw new ConflictError('The preview is still being made.', { reason: 'PREVIEW_NOT_READY' });
    }
    const contentType = as === 'thumbnail' ? 'image/webp' : (file.contentType ?? '');
    if (!INLINE_TYPES.has(contentType)) throw notFound('This file has no preview.');
    return { kind: 'stream', body: storage.readStream(key), contentType, byteCount: kind === 'pdf' ? Number(file.byteCount) : null, fileName: file.fileName, disposition: 'inline' };
}

/**
 * The local store's download (`GET /files/:id/content?token=`, and a page's
 * twin): the token is the person's, for this attachment, minted by
 * {@link readAttachmentFile} within the last five minutes; the parent's rule
 * is asked again.
 */
export async function readAttachmentContent(ctx: RequestContext, attachmentId: string, token: string, now: Date = new Date(), scope: FileReadScope = ITEM_FILE_READS): Promise<FileRead> {
    scope.assertRead(ctx);
    const refusal = downloadTokenRefusal(token, { tenantId: ctx.tenantId, attachmentId, userId: ctx.userId }, now);
    if (refusal) {
        logger.info('file download token refused', { component: 'files', reason: refusal });
        throw forbidden('This download link has expired. Download the file again.');
    }
    const row = await runInTenantContext(ctx, (db) => scope.load(db, ctx, attachmentId));
    const file = row.storedFile;
    assertServable(file);
    const storage = getStorageByName(file.provider);
    return {
        kind: 'stream',
        body: storage.readStream(file.storageKey),
        contentType: 'application/octet-stream',
        byteCount: Number(file.byteCount),
        fileName: file.fileName,
        disposition: 'attachment',
    };
}
