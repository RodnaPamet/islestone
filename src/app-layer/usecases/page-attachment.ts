/**
 * Files on pages and canvases (sub-phase 4.4c; docs/porting/maps/4.4.md,
 * "Attachments on items, comments and pages", "Keys and who sees what" and
 * "Rules no decision names (4.4c, as built)"; ADR 0017; ADR 0016 as amended;
 * docs/files.md, "Pages and canvases (4.4c)").
 *
 * A canvas is a page, so everything here holds for both kinds. A page has
 * three kinds of file:
 *
 *   - its own LISTED attachments, in the page's Attachments panel
 *     (`pages.edit` to attach or remove, `pages.view` to read);
 *   - EMBEDDED images: an image node of a text page or an image on a canvas
 *     names one by its id and nothing else. Uploaded under `pages.edit`,
 *     never removed by a person (a version may bring the image back): they go
 *     with the page;
 *   - its comments' files, which follow the comment (`pages.comment`, the
 *     author attaches while writing and removes; the comment's delete takes
 *     them).
 *
 * The routes are the pages' own (`/pages/:pageId/uploads`, `/attachments`,
 * `/files`), so each carries a `pages.*` key literally and an item's routes
 * never serve a page's file. The upload path, the check, the caps and the
 * read are 4.4b's (`attachment.ts`), shared, not written again.
 *
 * Written fresh for Islestone.
 */
import { logEvent } from '../events/audit';
import { mayAttachToPage, mayAttachToPageComment, mayRemovePageCommentAttachment } from '../policies/attachment.policies';
import { assertCanCommentOnPages, assertCanEditPages, assertCanReadPages, mayCommentOnPages, mayEditPages } from '../policies/page.policies';
import { visibleProjects } from '../policies/project-visibility';
import { FileRepository, type AttachmentReadRow, type FileUploadRow } from '../repositories/FileRepository';
import { PageCommentRepository } from '../repositories/PageCommentRepository';
import type { RequestContext } from '../types';
import {
    attachmentDataOf,
    checksUnavailable,
    namesOf,
    refuseFileWrite,
    removeLockedAttachmentInTx,
    storageOff,
    tooMany,
    type FileReadScope,
    type UploadSurface,
} from './attachment';
import { bindUploadInTx, parentColumnsOf } from './attachment-bind';
import { reserveUploadInTx } from './file-upload';
import { loadReadablePage } from './page';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext, runInTenantReadContext } from '@/lib/db-context';
import { badRequest, ConflictError, forbidden, notFound } from '@/lib/errors/types';
import {
    ATTACHMENTS_PER_PARENT,
    COMMENT_UPLOADS_MAX,
    EMBEDDED_PER_PAGE,
    type AttachmentData,
    type PageAttachmentsData,
} from '@/lib/files/attachments';
import { scannerAnswers } from '@/lib/files/scanner-health';
import { configuredStorageName } from '@/lib/storage';

/** Where a page upload goes: the page's panel, its text or canvas (an image), or a comment being written. */
export const PAGE_UPLOAD_TARGETS = ['LISTED', 'EMBEDDED', 'COMMENT'] as const;
export type PageUploadTarget = (typeof PAGE_UPLOAD_TARGETS)[number];

export interface StartPageUploadInput {
    pageId: string;
    target: PageUploadTarget;
    fileName: string;
    byteCount: bigint;
}

/** The routes one page's uploads are reached through. */
export function pageUploads(pageId: string): UploadSurface {
    return { kind: 'page', pageId };
}

function archivedRefusal(): ConflictError {
    return new ConflictError('This project is archived. Unarchive it to change its pages.', { reason: 'PROJECT_ARCHIVED' });
}

/** The page, readable by the caller, and whether its project is archived. */
async function loadPage(db: PrismaTx, ctx: RequestContext, pageId: string): Promise<{ id: string; archived: boolean }> {
    const { page, scope } = await loadReadablePage(db, ctx, await visibleProjects(ctx, db), pageId);
    return { id: page.id, archived: scope.kind === 'project' && scope.archived };
}

/**
 * A tus creation on a page (`POST /pages/:pageId/uploads`, `pages.view`; the
 * target's own key is asked here: `pages.edit` for the page's files and its
 * images, `pages.comment` for a comment's draft). The checks, then the
 * reservation and the row in one transaction.
 */
export async function startPageUpload(ctx: RequestContext, input: StartPageUploadInput, now: Date = new Date()): Promise<FileUploadRow> {
    assertCanReadPages(ctx);
    const comment = input.target === 'COMMENT';
    if (comment ? !mayCommentOnPages(ctx) : !mayEditPages(ctx)) {
        await refuseFileWrite(ctx, 'Page', input.pageId, comment ? 'ATTACH_NEEDS_COMMENT' : 'ATTACH_NEEDS_EDIT', 'You cannot attach files here.');
    }
    if (input.byteCount <= BigInt(0)) throw badRequest('An empty file cannot be attached.', { reason: 'FILE_EMPTY' });
    if (!configuredStorageName()) throw storageOff();
    if (!(await scannerAnswers())) throw checksUnavailable();

    return runInTenantContext(ctx, async (db) => {
        const settings = await FileRepository.getSettings(db, ctx);
        if (settings && !settings.attachmentsOn) {
            throw new ConflictError('Attachments are turned off in this workspace.', { reason: 'ATTACHMENTS_OFF' });
        }
        const page = await loadPage(db, ctx, input.pageId);
        if (page.archived) throw archivedRefusal();
        if (comment) {
            if ((await FileRepository.countPageCommentDrafts(db, ctx, page.id, now)) >= COMMENT_UPLOADS_MAX) throw tooMany(COMMENT_UPLOADS_MAX);
        } else {
            const placement = input.target === 'EMBEDDED' ? 'EMBEDDED' : 'LISTED';
            const cap = placement === 'EMBEDDED' ? EMBEDDED_PER_PAGE : ATTACHMENTS_PER_PARENT;
            if ((await FileRepository.countPageAttachments(db, ctx, page.id, placement, now)) >= cap) throw tooMany(cap);
        }
        const upload = await reserveUploadInTx(
            db,
            ctx,
            {
                parent: comment ? 'COMMENT' : 'PAGE',
                workItemId: null,
                commentId: null,
                pageId: page.id,
                intakeRequestId: null,
                placement: input.target === 'EMBEDDED' ? 'EMBEDDED' : 'LISTED',
                fileName: input.fileName,
                byteCount: input.byteCount,
                completed: false,
            },
            now,
        );
        await logEvent(db, ctx, {
            action: 'FILE_UPLOAD_STARTED',
            entityType: 'FileUpload',
            entityId: upload.id,
            details: 'An upload was started',
            detailsJson: { category: 'entity_lifecycle', entityName: 'FileUpload', operation: 'created' },
            metadata: { parent: comment ? 'COMMENT' : 'PAGE', pageId: page.id, placement: upload.placement, byteCount: Number(input.byteCount) },
        });
        return upload;
    });
}

/**
 * `GET /pages/:pageId/attachments`: the page's own listed files and its
 * embedded images (the image nodes and the canvas read each one's state from
 * here), and whether the caller may attach. Two bounded reads.
 */
export async function listPageAttachments(ctx: RequestContext, pageId: string): Promise<PageAttachmentsData> {
    assertCanReadPages(ctx);
    return runInTenantReadContext(ctx, async (db) => {
        const page = await loadPage(db, ctx, pageId);
        const rows = await FileRepository.listPageFiles(db, ctx, page.id);
        const names = await namesOf(db, ctx, rows);
        const remove = mayAttachToPage(ctx, page);
        const settings = await FileRepository.getSettings(db, ctx);
        const open = configuredStorageName() !== null && (settings?.attachmentsOn ?? true);
        return {
            attachments: rows.filter((r) => r.placement === 'LISTED').map((r) => attachmentDataOf(ctx, r, names, remove)),
            // An embedded image is never removed by a person.
            embedded: rows.filter((r) => r.placement === 'EMBEDDED').map((r) => attachmentDataOf(ctx, r, names, false)),
            viewer: { attach: open && remove, attachToComment: open && mayAttachToPageComment(ctx, page) },
        };
    });
}

/** The files of one read of a page's comments, by comment (`listPageComments`). */
export async function pageCommentAttachmentsInTx(
    db: PrismaTx,
    ctx: RequestContext,
    page: { id: string; archived: boolean },
    comments: ReadonlyArray<{ id: string; authorUserId: string }>,
): Promise<Map<string, AttachmentData[]>> {
    const rows = await FileRepository.listPageCommentAttachments(db, ctx, page.id, comments.map((c) => c.id));
    const out = new Map<string, AttachmentData[]>();
    if (rows.length === 0) return out;
    const names = await namesOf(db, ctx, rows);
    const byId = new Map(comments.map((c) => [c.id, c]));
    for (const row of rows) {
        const comment = row.commentId ? byId.get(row.commentId) : undefined;
        if (!comment) continue;
        const data = attachmentDataOf(ctx, row, names, mayRemovePageCommentAttachment(ctx, comment, page));
        out.set(comment.id, [...(out.get(comment.id) ?? []), data]);
    }
    return out;
}

/**
 * `addPageComment`'s binding: the drafts the request names become the new
 * comment's attachments, in its transaction. Every id must be the caller's
 * own finished, unbound draft on this page, or the post is refused whole.
 */
export async function bindPageCommentUploadsInTx(db: PrismaTx, ctx: RequestContext, pageId: string, commentId: string, uploadIds: readonly string[]): Promise<string[]> {
    const wanted = [...new Set(uploadIds)];
    if (wanted.length === 0) return [];
    if (!mayCommentOnPages(ctx)) throw forbidden('You cannot attach files to comments.');
    if (wanted.length > COMMENT_UPLOADS_MAX) throw tooMany(COMMENT_UPLOADS_MAX);
    const locked = await FileRepository.lockPageCommentDrafts(db, ctx, pageId, wanted);
    if (locked.length !== wanted.length) {
        const missing = wanted.filter((id) => !locked.includes(id));
        throw badRequest('Some files are still uploading or are not yours to attach here.', { reason: 'UPLOADS_NOT_READY', uploadIds: missing });
    }
    const uploads = await FileRepository.uploadsByIds(db, ctx, locked);
    await FileRepository.bindCommentDrafts(db, ctx, locked, commentId);
    const files = await FileRepository.filesByIds(db, ctx, uploads.map((u) => u.storedFileId).filter((id): id is string => id !== null));
    const byId = new Map(files.map((f) => [f.id, f]));
    const ids: string[] = [];
    for (const upload of uploads) {
        const file = upload.storedFileId ? byId.get(upload.storedFileId) : undefined;
        if (!file) continue;
        // guardrail-allow: n+1 — one bind per draft of a bounded post (COMMENT_UPLOADS_MAX).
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

/** `DELETE /pages/:pageId/attachments/:attachmentId`: one of the page's own listed files (`pages.edit`). */
export async function removePageAttachment(ctx: RequestContext, pageId: string, attachmentId: string, now: Date = new Date()): Promise<{ removed: true }> {
    assertCanEditPages(ctx);
    return runInTenantContext(ctx, async (db) => {
        const page = await loadPage(db, ctx, pageId);
        if (page.archived) throw archivedRefusal();
        if (!(await FileRepository.lockAttachment(db, ctx, attachmentId))) throw notFound('Attachment not found');
        const row = await FileRepository.findAttachment(db, ctx, attachmentId);
        if (!row || row.pageId !== page.id || row.commentId !== null || row.parent !== 'PAGE') throw notFound('Attachment not found');
        if (row.placement === 'GENERATED') {
            // An electrical design's pack PDF (4.6g): replaced when it is made again, never removed by hand.
            throw new ConflictError("The documentation pack's PDF is replaced when it is made again, not removed.", { reason: 'ATTACHMENT_GENERATED' });
        }
        if (row.placement !== 'LISTED') {
            // An image in the text or on the canvas goes with the page: a version may bring it back.
            throw new ConflictError('An image in the page is removed from the page itself, not from its files.', { reason: 'ATTACHMENT_EMBEDDED' });
        }
        await removeLockedAttachmentInTx(db, ctx, row, now);
        return { removed: true as const };
    });
}

/**
 * `DELETE /pages/:pageId/comments/:commentId/attachments/:attachmentId`: the
 * comment's author removes one of its files (`pages.comment`, decision 53).
 */
export async function removePageCommentAttachment(
    ctx: RequestContext,
    pageId: string,
    commentId: string,
    attachmentId: string,
    now: Date = new Date(),
): Promise<{ removed: true }> {
    assertCanCommentOnPages(ctx);
    return runInTenantContext(ctx, async (db) => {
        const page = await loadPage(db, ctx, pageId);
        if (page.archived) throw archivedRefusal();
        const comment = await PageCommentRepository.lock(db, ctx, page.id, commentId);
        if (!comment) throw notFound('Comment not found');
        if (comment.authorUserId !== ctx.userId) {
            await refuseFileWrite(ctx, 'Comment', commentId, 'COMMENT_FILES_AUTHOR_ONLY', "Only the comment's author can remove its files.");
        }
        if (!(await FileRepository.lockAttachment(db, ctx, attachmentId))) throw notFound('Attachment not found');
        const row = await FileRepository.findAttachment(db, ctx, attachmentId);
        if (!row || row.pageId !== page.id || row.commentId !== commentId || row.parent !== 'COMMENT') throw notFound('Attachment not found');
        await removeLockedAttachmentInTx(db, ctx, row, now);
        return { removed: true as const };
    });
}

/** Read one of this page's files under the page's view rule: 404 for anything else. */
async function readablePageAttachment(db: PrismaTx, ctx: RequestContext, pageId: string, attachmentId: string): Promise<AttachmentReadRow> {
    const row = await FileRepository.findAttachment(db, ctx, attachmentId);
    if (!row || row.pageId !== pageId || row.workItemId !== null || (row.parent !== 'PAGE' && row.parent !== 'COMMENT')) throw notFound('File not found');
    await loadPage(db, ctx, pageId);
    if (row.commentId !== null && !(await PageCommentRepository.isLive(db, ctx, pageId, row.commentId))) throw notFound('File not found');
    return row;
}

/** The read scope of one page's files (`GET /pages/:pageId/files/:attachmentId`, `pages.view`). */
export function pageFileReads(pageId: string): FileReadScope {
    return {
        assertRead: assertCanReadPages,
        load: (db, ctx, attachmentId) => readablePageAttachment(db, ctx, pageId, attachmentId),
        contentPath: (row) => `/pages/${encodeURIComponent(pageId)}/files/${encodeURIComponent(row.id)}/content`,
    };
}
