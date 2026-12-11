/**
 * Binding a finished upload's file as an attachment (sub-phase 4.4b;
 * docs/porting/maps/4.4.md, "The upload path", step 3, and "Search over file
 * names", "One write seam"; ADR 0017; owner decision 452).
 *
 * The one path from an upload to an `Attachment` row, shared by the upload's
 * finish (tus `onUploadFinish`), the check's claim (an upload finished before
 * the finish bound it) and a comment's post (`addComment` binding the drafts
 * its request names). Each runs in the caller's transaction:
 *
 *   - {@link makePendingFileInTx}: the `StoredFile` row, `PENDING`, due at
 *     once (`nextCheckAt` now, so `file-check`'s lease takes it), named on the
 *     upload; the browser shows "Checking for malware…" from here;
 *   - {@link bindUploadInTx}: the `Attachment` row and, for a listed
 *     attachment of an item, a page (4.4c) or a comment of either, its name's search vector
 *     through `SearchVectorRepository`'s seam, in the same transaction, so a
 *     file is found by its name from the moment it is listed.
 *
 * A comment's draft (an upload attached while the comment is written, its
 * `commentId` NULL) gets its pending file at the finish and its attachment
 * when the comment is posted.
 *
 * Written fresh for Islestone.
 */
import type { PrismaTx } from '@/lib/db-context';
import { storageProviderEnum, type StorageProviderName } from '@/lib/storage';

import { logEvent } from '../events/audit';
import { FileRepository, type FileParentColumns, type FileUploadRow, type StoredFileRow } from '../repositories/FileRepository';
import { SearchVectorRepository } from '../repositories/SearchVectorRepository';
import type { RequestContext } from '../types';

/** A draft: a comment's upload made before the comment exists. */
export function isCommentDraft(upload: Pick<FileUploadRow, 'parent' | 'commentId'>): boolean {
    return upload.parent === 'COMMENT' && upload.commentId === null;
}

/** The pending file of a finished upload, claimed on it; `null` when another claim won. */
export async function makePendingFileInTx(
    db: PrismaTx,
    ctx: RequestContext,
    upload: FileUploadRow,
    storageName: StorageProviderName,
    nextCheckAt: Date,
): Promise<StoredFileRow | null> {
    const file = await FileRepository.createPendingFile(db, ctx, {
        provider: storageProviderEnum(storageName),
        fileName: upload.fileName,
        byteCount: upload.byteCount,
        uploadedByUserId: upload.uploadedByUserId,
        nextCheckAt,
    });
    if ((await FileRepository.claimUpload(db, ctx, upload.id, file.id)) !== 1) return null;
    return file;
}

/**
 * The attachment of a file to its parent, with its name's vector. `fileName`
 * is the decrypted name (the upload's or the file's). When the file is
 * already CLEAN (a draft bound after its check), the `ATTACHMENT_ADDED` entry
 * is written here; otherwise the check's promotion writes it.
 */
export async function bindUploadInTx(
    db: PrismaTx,
    ctx: RequestContext,
    input: {
        storedFileId: string;
        createdByUserId: string;
        fileName: string;
        parent: FileParentColumns;
        fileCheck: StoredFileRow['check'];
        byteCount: bigint;
        /** A page's pack PDF (4.6g, owner decision 593): the underlays it drew and those it could not draw yet. */
        packUnderlays?: { drawn: string[]; waiting: string[] };
    },
): Promise<{ id: string }> {
    const row = await FileRepository.createAttachment(db, ctx, {
        storedFileId: input.storedFileId,
        createdByUserId: input.createdByUserId,
        ...input.parent,
        ...(input.packUnderlays ? { packUnderlaysJson: { drawn: input.packUnderlays.drawn, waiting: input.packUnderlays.waiting } } : {}),
    });
    // A listed attachment of an item, a page (4.4c) or a comment of either is
    // found by its name; an embedded image and an intake request's file never.
    const { workItemId, pageId } = input.parent;
    if (input.parent.placement === 'LISTED' && input.parent.parent !== 'INTAKE_REQUEST' && (workItemId === null) !== (pageId === null)) {
        await SearchVectorRepository.replaceForSource(
            db,
            ctx,
            { kind: 'attachmentName', attachmentId: row.id, workItemId, pageId, commentId: input.parent.commentId },
            input.fileName,
        );
    }
    if (input.fileCheck === 'CLEAN') {
        await logEvent(db, ctx, {
            action: 'ATTACHMENT_ADDED',
            entityType: 'Attachment',
            entityId: row.id,
            details: 'An attachment was added',
            detailsJson: { category: 'entity_lifecycle', entityName: 'Attachment', operation: 'created' },
            metadata: { parent: input.parent.parent, storedFileId: input.storedFileId, byteCount: Number(input.byteCount), uploadedByUserId: input.createdByUserId },
        });
    }
    return row;
}

/** The parent columns an upload names, as its attachment carries them. */
export function parentColumnsOf(upload: FileUploadRow): FileParentColumns {
    return {
        parent: upload.parent,
        workItemId: upload.workItemId,
        commentId: upload.commentId,
        pageId: upload.pageId,
        intakeRequestId: upload.intakeRequestId,
        checkResultId: upload.checkResultId,
        checklistRecordId: upload.checklistRecordId,
        placement: upload.placement,
    };
}
