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
