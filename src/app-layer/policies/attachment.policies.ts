/**
 * Who may attach and remove files (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Keys and who sees what"; owner decision 456). The parent decides (rule 7):
 *
 *   - reading an attachment takes the parent's view key and visibility
 *     (`work_items.view` and the project's visibility, for an item and its
 *     comments);
 *   - attaching to or removing from an item takes `work_items.edit`;
 *   - a comment's attachments follow its edit rules (decision 53): its author
 *     attaches while writing it and removes them, holding
 *     `work_items.comment`; a marked answer's are locked as its text is
 *     (decision 113). An admin moderates by deleting the whole comment.
 *
 * The pages read these answers from the server (`viewer.attach`,
 * `removable`); a component never checks a role or a key.
 *
 * Written fresh for Islestone.
 */
import type { RequestContext } from '../types';
import { mayCommentOnPages, mayEditPages } from './page.policies';
import { mayEditWorkItems } from './work-item.policies';

/** May the caller comment on work items (the key the comments route takes)? */
export function mayCommentOnWorkItems(ctx: RequestContext): boolean {
    return ctx.appPermissions ? ctx.appPermissions.work_items?.comment === true : ctx.permissions.canWrite;
}

/** May the caller attach to or remove from this item (its project not archived)? */
export function mayAttachToItem(ctx: RequestContext, item: { project: { archivedAt: Date | null } }): boolean {
    return mayEditWorkItems(ctx) && item.project.archivedAt === null;
}

/** May the caller remove an attachment of this comment? Its author only, never the marked answer's. */
export function mayRemoveCommentAttachment(
    ctx: RequestContext,
    comment: { id: string; authorUserId: string },
    item: { answerCommentId: string | null; project: { archivedAt: Date | null } },
): boolean {
    return (
        mayCommentOnWorkItems(ctx) &&
        comment.authorUserId === ctx.userId &&
        item.answerCommentId !== comment.id &&
        item.project.archivedAt === null
    );
}

// ─── Pages (4.4c) ────────────────────────────────────────────────────────

/** Attach to a page, embed an image in it or remove one of its listed files: `pages.edit`, never in an archived project. */
export function mayAttachToPage(ctx: RequestContext, page: { archived: boolean }): boolean {
    return mayEditPages(ctx) && !page.archived;
}

/** Attach while writing a comment on a page: `pages.comment`, never in an archived project. */
export function mayAttachToPageComment(ctx: RequestContext, page: { archived: boolean }): boolean {
    return mayCommentOnPages(ctx) && !page.archived;
}

/** Remove a page comment's file: its author, while they may comment and the page's project is not archived. */
export function mayRemovePageCommentAttachment(ctx: RequestContext, comment: { authorUserId: string }, page: { archived: boolean }): boolean {
    return mayCommentOnPages(ctx) && comment.authorUserId === ctx.userId && !page.archived;
}

// ─── "Allow this file" (4.4c; decisions 462 and 520) ─────────────────────

/**
 * "Allow this file": an Owner's act (`admin.tenant_lifecycle`, which no other
 * built-in role holds), done by the signed-in person, never an API key. The
 * route carries the key; the usecase asserts this again; the sections offer
 * the button from it (`AttachmentData.allowable`).
 */
export function mayAllowFiles(ctx: RequestContext): boolean {
    return ctx.appPermissions?.admin?.tenant_lifecycle === true && !ctx.apiKeyId;
}
