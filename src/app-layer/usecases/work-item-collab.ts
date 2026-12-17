/**
 * Comments, watchers, links and labels on a work item (sub-phase 2.2).
 *
 * Copied from inflect-compliance `src/app-layer/usecases/task.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (comments 1773–1803, watchers
 * 1807–1853, links 1594–1657) and edited per docs/porting/maps/2.1-2.2.md:
 *
 *   - every write first checks the item is live and visible (the source's
 *     watcher removal did not), and refuses an archived project's item;
 *   - comment bodies are sanitised and stored encrypted; edits and deletes
 *     are new: the author edits, the author or a workspace admin deletes
 *     (moderation, audited as such; `comment.policies.ts`), deletes are soft;
 *   - watching and unwatching are mutations and are audited
 *     (`WORK_ITEM_WATCHER_ADDED` / `_REMOVED`, the source wrote nothing); the
 *     self/other split lives in the routes, so "watch someone else" without
 *     `work_items.edit` is an audited `requirePermission` denial, and the
 *     usecases keep their asserts for callers that are not routes;
 *   - links are `WorkItemLink` rows (a URL, pull request or commit), with no
 *     polymorphic entity targets;
 *   - attaching or detaching a label increases the item's version (ADR 0002 §9);
 *   - a comment's mentions (2.7d, decisions 127 to 130) are recorded in the
 *     write's transaction (`recordMentionsInTx`) and rung after the commit
 *     (`emitMentionBells`), before the watcher fan-out, which skips them; a
 *     page of comments carries each comment's recorded people (`mentions`),
 *     the only mentions the renderer shows as chips;
 *   - since 4.1g (decision 340) a comment's body is an item-text document
 *     (`bodyJson`) beside its plain-text projection (`body`), written
 *     together; a request may send a document or a plain string, accepted
 *     for good and converted by its lines (decision 372), its tokens
 *     mentioning when a person writes it (decision 374); the responses carry
 *     the document in `body` (`itemTextFromStored`).
 */
import { emitAutomationEvent } from '../automation';
import { emitWorkItemEvent } from '../automation/emit-item';
import { logEvent } from '../events/audit';
import { commentDeleteBasis, isMarkedAnswer, mayEditComment } from '../policies/comment.policies';
import { LabelRepository } from '../repositories/LabelRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { MentionRepository } from '../repositories/MentionRepository';
import { SearchVectorRepository } from '../repositories/SearchVectorRepository';
import {
    CommentRepository,
    WorkItemLinkRepository,
    WorkItemRepository,
    WorkItemWatcherRepository,
} from '../repositories/WorkItemRepository';
import {
    assertCanCommentOnWorkItems,
    assertCanEditWorkItems,
    assertCanReadWorkItems,
} from '../policies/work-item.policies';
import { visibleProjects } from '../policies/project-visibility';
import { mayReadPages } from '../policies/page.policies';
import { PageRepository } from '../repositories/PageRepository';
import { assertLabelsUsable, getWorkItem } from './work-item';
import { assertFieldWrite } from './field-set';
import { recordMentionsInTx, writesAsPerson } from './mention';
import { itemTextFromInput, itemTextFromStored, tokenAllowance, type ItemText, type ItemTextInput } from './item-text';
import { loadReadablePage } from './page';
import { bindCommentUploadsInTx, commentAttachmentsInTx } from './attachment';
import { emitCommentNotices } from './comment-email';
import { FileRepository } from '../repositories/FileRepository';
import { emitMentionBells, emitWatcherActivity, keyOf, loadVisibleItem, loadWritableItem, throwWriteConflict } from './work-item-shared';
import type { RequestContext } from '../types';
import { appendAuditEntryOrQueue } from '@/lib/audit';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext } from '@/lib/db-context';
import { badRequest, ConflictError, forbidden, notFound } from '@/lib/errors/types';
import { clampLimit, computeKeysetPage, decodeCursor, InvalidCursorError, type KeysetOrder } from '@/lib/pagination';
import { sanitizePlainText, sanitizeUrlText } from '@/lib/security/sanitize';
import { isRefId } from '@/lib/pages/ref-id';

/**
 * 409 `ANSWER_LOCKED`: the comment is its item's marked answer (2.4b-c,
 * decision 113). A validation of state, not an authority refusal: not audited.
 */
function answerLocked(verb: 'edit' | 'delete'): ConflictError {
    return new ConflictError(`This comment is the work item's answer. Clear the answer first, then ${verb} it.`, { reason: 'ANSWER_LOCKED' });
}

const COMMENT_ORDER: KeysetOrder = { column: 'createdAt', direction: 'desc', kind: 'date' };

/**
 * The link types (ADR 0006 "Link"). PAGE takes a page's id (4.1c); a canvas
 * is a page and is linked as one (decision 376: the `CANVAS` type was
 * retired, and migration `20270103120100_page_kind` checked no stored link
 * held it).
 */
export const WORK_ITEM_LINK_TYPES = ['URL', 'PULL_REQUEST', 'COMMIT', 'PAGE'] as const;
export type WorkItemLinkType = (typeof WORK_ITEM_LINK_TYPES)[number];
const URL_LINK_TYPES: ReadonlySet<WorkItemLinkType> = new Set(['URL', 'PULL_REQUEST', 'COMMIT']);

// ─── Comments ─────────────────────────────────────────────────────────────

export async function listComments(ctx: RequestContext, workItemId: string, query: { limit?: number; cursor?: string } = {}) {
    assertCanReadWorkItems(ctx);
    const limit = clampLimit(query.limit);
    let cursor;
    try {
        cursor = query.cursor ? decodeCursor(query.cursor, COMMENT_ORDER) : undefined;
    } catch (err) {
        if (err instanceof InvalidCursorError) throw badRequest('Invalid cursor.');
        throw err;
    }
    return runInTenantContext(ctx, async (db) => {
        const item = await loadVisibleItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        const rows = await CommentRepository.list(db, ctx, workItemId, { limit, cursor });
        const page = computeKeysetPage(rows, limit, COMMENT_ORDER);
        // Each comment's files (4.4b), one read for the page.
        const files = await commentAttachmentsInTx(db, ctx, item, page.items);
        // Each comment's recorded people (2.7d): the renderer's authority.
        const mentions = await MentionRepository.listForComments(db, ctx, workItemId, page.items.map((c) => c.id));
        const byComment = new Map<string, string[]>();
        for (const m of mentions) {
            if (!m.commentId) continue;
            byComment.set(m.commentId, [...(byComment.get(m.commentId) ?? []), m.mentionedUserId]);
        }
        return {
            ...page,
            items: page.items.map(({ bodyJson, ...c }) => {
                const mentioned = byComment.get(c.id) ?? [];
                return { ...c, body: itemTextFromStored(c.body, bodyJson, mentioned), mentions: mentioned, attachments: files.get(c.id) ?? [] };
            }),
        };
    });
}

/**
 * A comment's text as item text (4.1g): a document validated, a plain string
 * converted (decision 372), its tokens naming people for a person's own write
 * (decision 374). One that holds nothing a reader would see is refused.
 */
function cleanBody(ctx: RequestContext, body: ItemTextInput): ItemText {
    const text = itemTextFromInput(body, { field: 'comment', mentions: tokenAllowance(writesAsPerson(ctx)) });
    if (!text) throw badRequest('A comment needs some text.', { reason: 'COMMENT_EMPTY' });
    return text;
}

/**
 * What an import's comment brings (5.5a, decisions 729 and 735): its author,
 * the matched member or the workspace's system user, and the source's time.
 */
export interface ImportedCommentOptions {
    importId: string;
    authorUserId: string;
    createdAt?: Date;
}

/**
 * The comment path's in-transaction core (5.5a, decision 735; as 2.6a split
 * the create): the comment, its projection's search vector and its audit
 * entry. `addComment` runs it with the person's mentions, drafts and event;
 * an import runs it with `imported`, which records no mention (decision 129),
 * emits no automation event (decision 734) and names the import.
 */
export async function addCommentInTx(
    db: PrismaTx,
    ctx: RequestContext,
    item: { id: string; projectId: string; number: number; project: { keyPrefix: string } },
    text: Pick<ItemText, 'plainText' | 'json'>,
    imported?: ImportedCommentOptions,
) {
    const workItemId = item.id;
    const created = await CommentRepository.create(
        db,
        ctx,
        workItemId,
        { body: text.plainText, bodyJson: text.json },
        imported ? { authorUserId: imported.authorUserId, createdAt: imported.createdAt } : undefined,
    );
    // Its search vector (2.7f, ADR 0008), from the projection, in this transaction.
    await SearchVectorRepository.replaceForSource(db, ctx, { workItemId, commentId: created.id }, text.plainText);
    await logEvent(db, ctx, {
        action: 'COMMENT_ADDED',
        entityType: 'Comment',
        entityId: created.id,
        details: imported ? `Imported a comment on ${keyOf(item)}` : `Commented on ${keyOf(item)}`,
        detailsJson: { category: 'entity_lifecycle', entityName: 'Comment', operation: 'created', ...(imported ? { via: 'import' as const } : {}) },
        metadata: imported ? { workItemId, importId: imported.importId, authorUserId: imported.authorUserId } : { workItemId },
    });
    return created;
}

export interface AddCommentOptions {
    /**
     * Run in the comment's own transaction after its writes (5.4d: a reply
     * by email settles its row there, so one message becomes one comment).
     */
    inTx?: (db: PrismaTx, created: { id: string }) => Promise<void>;
}

export async function addComment(ctx: RequestContext, workItemId: string, input: { body: ItemTextInput; uploadIds?: readonly string[] }, options: AddCommentOptions = {}) {
    assertCanCommentOnWorkItems(ctx);
    const text = cleanBody(ctx, input.body);
    const { comment, item, mentioned, mentions, files } = await runInTenantContext(ctx, async (db) => {
        const item = await loadWritableItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        const created = await addCommentInTx(db, ctx, item, text);
        // The drafts the person attached while writing it (4.4b), bound in this transaction.
        const bound = await bindCommentUploadsInTx(db, ctx, workItemId, created.id, input.uploadIds ?? []);
        const files = bound.length > 0 ? ((await commentAttachmentsInTx(db, ctx, item, [created])).get(created.id) ?? []) : [];
        const m = await recordMentionsInTx(db, ctx, { workItemId, projectId: item.projectId, key: keyOf(item), commentId: created.id }, text.mentionIds);
        // An automation's own comment emits too (the map's rule 3); the depth limit bounds it.
        await emitAutomationEvent(
            ctx,
            {
                event: 'COMMENT_ADDED',
                entityType: 'Comment',
                entityId: created.id,
                stableKey: created.id,
                ...(ctx.userId ? { actorUserId: ctx.userId } : {}),
                data: { projectId: item.projectId, workItemId, authorUserId: ctx.userId },
            },
            db,
        );
        if (options.inTx) await options.inTx(db, created);
        return { comment: created, item, mentioned: m.notify, mentions: m.recorded, files };
    });
    // After the commit: the mention bells, then the comment's own notices to
    // the watchers who chose them (5.4d), then the watchers' fan-out (not the
    // people just mentioned, nor those the comment's own bell rang).
    const shownItem = { id: workItemId, title: item.title, key: keyOf(item) };
    await emitMentionBells(ctx, shownItem, { commentId: comment.id, document: text.document }, mentioned);
    const rung = await emitCommentNotices(ctx, { ...shownItem, projectId: item.projectId }, { id: comment.id, document: text.document }, mentioned);
    await emitWatcherActivity(ctx, [{ workItemId, kind: 'commented', discriminator: comment.id, detail: 'new comment', skipUserIds: [...mentioned, ...rung] }]);
    const { bodyJson: _stored, ...shown } = comment;
    return { ...shown, body: text.document, workItemId, mentions, attachments: files };
}

/**
 * A refusal decided here, after the route's key admitted the caller, writes
 * the same hash-chained `AUTHZ_DENIED` entry a `requirePermission` denial
 * writes (in a transaction of its own, so the request's rollback keeps it),
 * then answers 403.
 */
async function refuseComment(ctx: RequestContext, commentId: string, verb: 'edit' | 'delete', message: string): Promise<never> {
    await appendAuditEntryOrQueue({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        actorType: ctx.apiKeyId ? 'API_KEY' : 'USER',
        entity: 'Comment',
        entityId: commentId,
        action: 'AUTHZ_DENIED',
        details: `Comment ${verb} refused`,
        detailsJson: {
            category: 'access',
            event: 'authz_denied',
            reason: verb === 'edit' ? 'COMMENT_EDIT_AUTHOR_ONLY' : 'COMMENT_DELETE_AUTHOR_OR_ADMIN',
            role: ctx.role,
        },
        requestId: ctx.requestId,
        metadataJson: { role: ctx.role, verb },
    });
    throw forbidden(message);
}

export async function editComment(ctx: RequestContext, workItemId: string, commentId: string, input: { body: ItemTextInput }) {
    assertCanCommentOnWorkItems(ctx);
    const text = cleanBody(ctx, input.body);
    const outcome = await runInTenantContext(ctx, async (db) => {
        // The item first: its mentions lock the people's memberships, and a
        // member's removal locks the items it writes before it deletes the
        // membership. Unlike adding a comment (whose insert holds the item),
        // an edit touches no item row, so without this it met the removal
        // in the opposite order and deadlocked (Hardening H2, issue #109).
        await WorkItemRepository.lockForWrite(db, ctx, [workItemId]);
        const item = await loadWritableItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        const comment = await CommentRepository.get(db, ctx, workItemId, commentId);
        if (!comment) throw notFound('Comment not found');
        if (!mayEditComment(ctx, comment)) {
            await refuseComment(ctx, commentId, 'edit', 'Only the comment\'s author can edit it.');
        }
        if (isMarkedAnswer(comment, item)) throw answerLocked('edit');
        await CommentRepository.edit(db, ctx, workItemId, commentId, { body: text.plainText, bodyJson: text.json });
        await SearchVectorRepository.replaceForSource(db, ctx, { workItemId, commentId }, text.plainText);
        await logEvent(db, ctx, {
            action: 'COMMENT_EDITED',
            entityType: 'Comment',
            entityId: commentId,
            details: 'Edited a comment',
            detailsJson: { category: 'entity_lifecycle', entityName: 'Comment', operation: 'updated', changedFields: ['body'] },
            metadata: { workItemId },
        });
        // Only people the edit adds are recorded and notified (2.7d).
        const source = { workItemId, projectId: item.projectId, key: keyOf(item), commentId };
        const m = await recordMentionsInTx(db, ctx, source, text.mentionIds);
        return { item, mentioned: m.notify, mentions: m.recorded };
    });
    await emitMentionBells(ctx, { id: workItemId, title: outcome.item.title, key: keyOf(outcome.item) }, { commentId, document: text.document }, outcome.mentioned);
    return { id: commentId, edited: true, body: text.document, mentions: outcome.mentions };
}

export async function deleteComment(ctx: RequestContext, workItemId: string, commentId: string) {
    assertCanCommentOnWorkItems(ctx);
    return runInTenantContext(ctx, async (db) => {
        const item = await loadWritableItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        const comment = await CommentRepository.get(db, ctx, workItemId, commentId);
        if (!comment) throw notFound('Comment not found');
        const basis = commentDeleteBasis(ctx, comment);
        if (!basis) {
            await refuseComment(ctx, commentId, 'delete', 'Only the comment\'s author or a workspace admin can delete it.');
        }
        if (isMarkedAnswer(comment, item)) throw answerLocked('delete');
        await CommentRepository.softDelete(db, ctx, workItemId, commentId);
        // A deleted comment is never found (2.7f): its vector goes in this transaction.
        await SearchVectorRepository.removeForSource(db, ctx, { workItemId, commentId });
        // A deleted comment mentions nobody (2.7d); its text stays until the purge.
        await MentionRepository.removeForComment(db, ctx, workItemId, commentId);
        // Its files go with it (4.4b), kept until the attachment purge; their
        // name vectors stay and the search function skips a deleted attachment.
        await FileRepository.softDeleteCommentAttachments(db, ctx, workItemId, commentId, new Date(), crypto.randomUUID());
        // An admin removing someone else's comment is moderation, and the
        // trail says so: its own action, and the author it acted on.
        const moderation = basis === 'moderation';
        await logEvent(db, ctx, {
            action: moderation ? 'COMMENT_MODERATED' : 'COMMENT_DELETED',
            entityType: 'Comment',
            entityId: commentId,
            details: moderation ? 'Deleted another member\'s comment (moderation)' : 'Deleted a comment',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Comment',
                operation: 'deleted',
                summary: moderation ? 'moderation' : 'author',
            },
            metadata: { workItemId, basis, authorUserId: comment.authorUserId },
        });
        return { deleted: true, basis };
    });
}

// ─── Watchers ─────────────────────────────────────────────────────────────

export async function listWatchers(ctx: RequestContext, workItemId: string) {
    assertCanReadWorkItems(ctx);
    return runInTenantContext(ctx, async (db) => {
        await loadVisibleItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        return WorkItemWatcherRepository.list(db, ctx, workItemId);
    });
}

async function changeWatcher(ctx: RequestContext, workItemId: string, userId: string, add: boolean) {
    const self = userId === ctx.userId;
    return runInTenantContext(ctx, async (db) => {
        // Adding: the item, then the person's membership FOR KEY SHARE, in a
        // member's removal's own order (its items, then the membership), so a
        // removal in flight is waited for and refused as naming a non-member,
        // never met by the watcher row's foreign key (Hardening H2, issue #109).
        if (add) await WorkItemRepository.lockForWrite(db, ctx, [workItemId]);
        const item = await loadVisibleItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        if (add) {
            const active = await MembershipRepository.lockActiveUserIds(db, ctx, [userId]);
            if (!active.has(userId)) throw badRequest('A watcher must be an active member of this workspace.');
            await WorkItemWatcherRepository.add(db, ctx, workItemId, userId);
        } else {
            await WorkItemWatcherRepository.remove(db, ctx, workItemId, userId);
        }
        await logEvent(db, ctx, {
            action: add ? 'WORK_ITEM_WATCHER_ADDED' : 'WORK_ITEM_WATCHER_REMOVED',
            entityType: 'WorkItem',
            entityId: workItemId,
            details: `${add ? 'Watching' : 'Stopped watching'} ${keyOf(item)}`,
            detailsJson: {
                category: 'relationship',
                operation: add ? 'linked' : 'unlinked',
                sourceEntity: 'WorkItem',
                sourceId: workItemId,
                targetEntity: 'TenantMembership',
                targetId: userId,
                relation: 'watcher',
            },
            metadata: { watcherUserId: userId, self },
        });
        return { watching: add, userId };
    });
}

/** The caller watches the item (`work_items.view`). */
export async function watchWorkItem(ctx: RequestContext, workItemId: string) {
    assertCanReadWorkItems(ctx);
    return changeWatcher(ctx, workItemId, ctx.userId, true);
}

/** The caller stops watching the item (`work_items.view`). */
export async function unwatchWorkItem(ctx: RequestContext, workItemId: string) {
    assertCanReadWorkItems(ctx);
    return changeWatcher(ctx, workItemId, ctx.userId, false);
}

/** Add another member as a watcher (`work_items.edit`). */
export async function addWatcher(ctx: RequestContext, workItemId: string, userId: string) {
    assertCanEditWorkItems(ctx);
    if (userId === ctx.userId) return watchWorkItem(ctx, workItemId);
    return changeWatcher(ctx, workItemId, userId, true);
}

/** Remove another member as a watcher (`work_items.edit`). */
export async function removeWatcher(ctx: RequestContext, workItemId: string, userId: string) {
    assertCanEditWorkItems(ctx);
    if (userId === ctx.userId) return unwatchWorkItem(ctx, workItemId);
    return changeWatcher(ctx, workItemId, userId, false);
}

// ─── Links ────────────────────────────────────────────────────────────────

/**
 * An item's links. A page link (4.1c, decision 353) carries the page's
 * current title and `access`, read under the page's visibility: a page the
 * caller may not read (or one deleted, or a caller without `pages.view`)
 * reads `access: 'none'` with no title.
 */
export async function listWorkItemLinks(ctx: RequestContext, workItemId: string) {
    assertCanReadWorkItems(ctx);
    return runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        await loadVisibleItem(db, ctx, v, workItemId);
        const links = await WorkItemLinkRepository.listByWorkItem(db, ctx, workItemId);
        const pageIds = links.filter((l) => l.type === 'PAGE').map((l) => l.location);
        const pages = pageIds.length > 0 && mayReadPages(ctx) ? new Map((await PageRepository.refsByIds(db, ctx, v, pageIds)).map((p) => [p.id, p])) : new Map<string, { title: string }>();
        return links.map((l) => {
            if (l.type !== 'PAGE') return l;
            const page = pages.get(l.location);
            return page ? { ...l, title: page.title, access: 'read' as const } : { ...l, title: null, access: 'none' as const };
        });
    });
}

export async function addWorkItemLink(
    ctx: RequestContext,
    workItemId: string,
    input: { type: WorkItemLinkType; location: string; title?: string | null },
) {
    assertCanEditWorkItems(ctx);
    if (input.type === 'PAGE') return addPageLink(ctx, workItemId, input.location);
    if (!URL_LINK_TYPES.has(input.type)) {
        throw badRequest('Unknown link type.');
    }
    // A URL is percent-encoded rather than run through `sanitizePlainText`,
    // which would decode `&region=` into `®ion=` (see `sanitizeUrlText`).
    const location = sanitizeUrlText(input.location);
    if (!/^https?:\/\//i.test(location)) throw badRequest('A link is an http or https URL.');
    const title = input.title ? sanitizePlainText(input.title).trim() || null : null;
    return runInTenantContext(ctx, async (db) => {
        const item = await loadWritableItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        const link = await WorkItemLinkRepository.link(db, ctx, workItemId, { type: input.type, location, title });
        await logEvent(db, ctx, {
            action: 'WORK_ITEM_LINKED',
            entityType: 'WorkItem',
            entityId: workItemId,
            details: `Linked ${keyOf(item)} to a ${input.type}`,
            detailsJson: {
                category: 'relationship',
                operation: 'linked',
                sourceEntity: 'WorkItem',
                sourceId: workItemId,
                targetEntity: 'WorkItemLink',
                targetId: link.id,
                relation: input.type,
            },
        });
        return link;
    });
}

/**
 * "Link a page" (4.1c, decision 353): a `PAGE` link whose location is the
 * page's id, shown with the page's current title. The caller must read the
 * page (`pages.view`, the page's visibility): one they cannot read is a 404,
 * as if absent. No title is stored; a page linked twice is one link.
 */
async function addPageLink(ctx: RequestContext, workItemId: string, rawPageId: string) {
    const pageId = rawPageId.trim();
    if (!isRefId(pageId)) throw badRequest('A page link names a page.', { reason: 'PAGE_ID' });
    if (!mayReadPages(ctx)) throw notFound('Page not found', { reason: 'PAGE_NOT_FOUND' });
    return runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const item = await loadWritableItem(db, ctx, v, workItemId);
        const { page } = await loadReadablePage(db, ctx, v, pageId);
        const existing = (await WorkItemLinkRepository.listByWorkItem(db, ctx, workItemId)).find((l) => l.type === 'PAGE' && l.location === page.id);
        if (existing) return { ...existing, title: page.title, access: 'read' as const };
        const link = await WorkItemLinkRepository.link(db, ctx, workItemId, { type: 'PAGE', location: page.id, title: null });
        await logEvent(db, ctx, {
            action: 'WORK_ITEM_LINKED',
            entityType: 'WorkItem',
            entityId: workItemId,
            details: `Linked ${keyOf(item)} to a page`,
            detailsJson: {
                category: 'relationship',
                operation: 'linked',
                sourceEntity: 'WorkItem',
                sourceId: workItemId,
                targetEntity: 'WorkItemLink',
                targetId: link.id,
                relation: 'PAGE',
            },
            metadata: { pageId: page.id },
        });
        return { ...link, title: page.title, access: 'read' as const };
    });
}

export async function removeWorkItemLink(ctx: RequestContext, workItemId: string, linkId: string) {
    assertCanEditWorkItems(ctx);
    return runInTenantContext(ctx, async (db) => {
        const item = await loadWritableItem(db, ctx, await visibleProjects(ctx, db), workItemId);
        const removed = await WorkItemLinkRepository.unlink(db, ctx, workItemId, linkId);
        if (!removed) throw notFound('Link not found');
        await logEvent(db, ctx, {
            action: 'WORK_ITEM_UNLINKED',
            entityType: 'WorkItem',
            entityId: workItemId,
            details: `Removed a link from ${keyOf(item)}`,
            detailsJson: {
                category: 'relationship',
                operation: 'unlinked',
                sourceEntity: 'WorkItem',
                sourceId: workItemId,
                targetEntity: 'WorkItemLink',
                targetId: linkId,
                relation: removed.type,
            },
        });
        return { deleted: true };
    });
}

// ─── Labels on an item ────────────────────────────────────────────────────

export async function addWorkItemLabels(ctx: RequestContext, workItemId: string, labelIds: readonly string[]) {
    assertCanEditWorkItems(ctx);
    const ids = [...new Set(labelIds)];
    return runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const item = await loadWritableItem(db, ctx, v, workItemId);
        await assertLabelsUsable(db, ctx, ids, item.teamId);
        // The type's field set (2.4b-b): hidden labels take none.
        await assertFieldWrite(db, ctx, item, { labelIds: ids });
        const result = await LabelRepository.attach(db, ctx, workItemId, ids);
        if (result.count > 0) {
            await WorkItemRepository.bumpVersionOf(db, ctx, v, workItemId);
            await logEvent(db, ctx, {
                action: 'WORK_ITEM_LABELS_CHANGED',
                entityType: 'WorkItem',
                entityId: workItemId,
                details: `Labelled ${keyOf(item)}`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'updated', changedFields: ['labels'] },
                metadata: { added: ids },
            });
            await emitWorkItemEvent(ctx, 'WORK_ITEM_LABELS_CHANGED', item, item.version + 1, { added: ids, removed: [] }, db);
        }
        return LabelRepository.listForItem(db, ctx, workItemId);
    });
}

export async function removeWorkItemLabel(ctx: RequestContext, workItemId: string, labelId: string) {
    assertCanEditWorkItems(ctx);
    return runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const item = await loadWritableItem(db, ctx, v, workItemId);
        const result = await LabelRepository.detach(db, ctx, workItemId, [labelId]);
        if (result.count === 0) throw notFound('Label not on this work item');
        // Required labels (2.4b-b): the last one of an open item stays (the throw undoes the detach).
        const left = await LabelRepository.listForItem(db, ctx, workItemId);
        if (left.length === 0) await assertFieldWrite(db, ctx, item, { labelIds: [] });
        await WorkItemRepository.bumpVersionOf(db, ctx, v, workItemId);
        await logEvent(db, ctx, {
            action: 'WORK_ITEM_LABELS_CHANGED',
            entityType: 'WorkItem',
            entityId: workItemId,
            details: `Removed a label from ${keyOf(item)}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'updated', changedFields: ['labels'] },
            metadata: { removed: [labelId] },
        });
        await emitWorkItemEvent(ctx, 'WORK_ITEM_LABELS_CHANGED', item, item.version + 1, { added: [], removed: [labelId] }, db);
        return LabelRepository.listForItem(db, ctx, workItemId);
    });
}

/**
 * Replace an item's labels with `labelIds` (the public API's `PUT
 * …/labels`, sub-phase 5.2b, owner decision 642): the labels added and
 * removed in one transaction, with the same rules as one label at a time
 * (`addWorkItemLabels`, `removeWorkItemLabel`): usable labels of the item's
 * team or the workspace, the type's field set (a hidden field takes none, a
 * required one is not emptied on an open item), one version, one audit entry
 * and one `WORK_ITEM_LABELS_CHANGED` event naming both lists. A single-field
 * change: `If-Match` optional, its version checked when named. The same set
 * writes nothing.
 */
export async function setWorkItemLabels(ctx: RequestContext, workItemId: string, labelIds: readonly string[], expectedVersion?: number) {
    assertCanEditWorkItems(ctx);
    const next = [...new Set(labelIds)];
    await runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        // The item's row first, as every write of one item's labels and fields does.
        await WorkItemRepository.lockForWrite(db, ctx, [workItemId]);
        const item = await loadWritableItem(db, ctx, v, workItemId);
        const current = new Set((await LabelRepository.listForItem(db, ctx, workItemId)).map((l) => l.labelId));
        const added = next.filter((id) => !current.has(id));
        const removed = [...current].filter((id) => !next.includes(id));
        if (added.length === 0 && removed.length === 0) {
            if (expectedVersion !== undefined && expectedVersion !== item.version) await throwWriteConflict(db, ctx, v, workItemId);
            return;
        }
        if (added.length > 0) await assertLabelsUsable(db, ctx, added, item.teamId);
        // The type's field set (2.4b-b): hidden labels take none; required ones are not emptied.
        await assertFieldWrite(db, ctx, item, { labelIds: next });
        // The version first: its WHERE is the version check (ADR 0002 §9).
        const count = await WorkItemRepository.updateVersioned(db, ctx, v, workItemId, expectedVersion, {});
        if (count === 0) await throwWriteConflict(db, ctx, v, workItemId);
        if (removed.length > 0) await LabelRepository.detach(db, ctx, workItemId, removed);
        if (added.length > 0) await LabelRepository.attach(db, ctx, workItemId, added);
        await logEvent(db, ctx, {
            action: 'WORK_ITEM_LABELS_CHANGED',
            entityType: 'WorkItem',
            entityId: workItemId,
            details: `Changed the labels of ${keyOf(item)}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'updated', changedFields: ['labels'] },
            metadata: { added, removed },
        });
        await emitWorkItemEvent(ctx, 'WORK_ITEM_LABELS_CHANGED', item, item.version + 1, { added, removed }, db);
    });
    return getWorkItem(ctx, workItemId);
}
