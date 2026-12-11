/**
 * Comments on pages (sub-phase 4.1d; docs/pages.md, "Comments";
 * docs/porting/maps/4.1.md, "Comments (decisions 355 and 356; 4.1d)"; ADR
 * 0015 §7; owner decisions 53, 129, 130, 355, 356 and 364).
 *
 *   - A page comment is a `Comment` row whose parent is a page. A root may
 *     be anchored to a text range (two Yjs relative positions, read by the
 *     panel against the live document; the anchored text is never stored)
 *     and resolved or reopened; a reply answers a root, one level deep (the
 *     trigger `comment_reply_one_level`). A canvas takes whole-page comments
 *     only (4.2's map: no anchor on a shape).
 *   - The text is rich from the first row (decision 356): the request's
 *     document passes `sanitizeRichTextDocument` (400 `RICH_TEXT_INVALID`
 *     naming the path), and the sanitised document and its plain-text
 *     projection are stored together, both encrypted. Nothing a client sends
 *     as the projection is taken. From 4.1g a plain string is accepted too
 *     (decision 372; `itemTextFromInput`).
 *   - Reads take `pages.view`; adding, replying, resolving and reopening take
 *     `pages.comment` (a reader who may comment need not edit: commenting
 *     writes nothing to the page). An archived project's pages take no
 *     comment write (409 `PROJECT_ARCHIVED`). An edit is its author's alone;
 *     a delete its author's or a workspace admin's, an admin's audited
 *     `COMMENT_MODERATED` (decision 53, `comment.policies.ts`, unchanged).
 *     Deleting a root deletes its replies in the same transaction.
 *   - Mentions are the item comments' rules for a page (decision 129): a
 *     person's own write records the `personMention` nodes of its document as
 *     `Mention` rows (`pageId` and `commentId` set), each an ACTIVE member with
 *     `pages.view` who may read the page (`pageMentionableAmong`); an edit
 *     records the people it adds and removes the rows of those it drops. The
 *     newly mentioned and the commenter watch the page (decision 364).
 *   - After the commit: the `PAGE_MENTIONED` bell (and its immediate email by
 *     preference) for the newly mentioned, then `PAGE_COMMENTED` for the
 *     page's other watchers who may still read it, never the author and never
 *     the text (decisions 130 and 364).
 *   - Audited with ids, never text: `PAGE_COMMENT_ADDED`, `_EDITED`,
 *     `_DELETED` (or `COMMENT_MODERATED`), `_RESOLVED`, `_REOPENED`,
 *     `PAGE_MENTIONED`, `PAGE_MENTIONS_REMOVED`, `PAGE_WATCHER_ADDED`.
 *   - Search (4.1f, decision 347): each comment's vector is written from its
 *     plain-text projection in the comment's transaction, replaced on an edit
 *     and removed with a delete (`PageSearchVectorRepository`, the seam).
 *
 * Written fresh for Islestone.
 */
import { emitPageEvent } from './page';
import { logEvent } from '../events/audit';
import { createPageCommentNotifications } from '../notifications/page-comment';
import { commentDeleteBasis, mayEditComment } from '../policies/comment.policies';
import { assertCanCommentOnPages, assertCanReadPages, mayCommentOnPages } from '../policies/page.policies';
import { visibleProjects } from '../policies/project-visibility';
import { FileRepository } from '../repositories/FileRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { MentionRepository } from '../repositories/MentionRepository';
import { PAGE_COMMENTS_MAX, PageCommentRepository, type PageCommentRow } from '../repositories/PageCommentRepository';
import { PageSearchVectorRepository } from '../repositories/PageSearchVectorRepository';
import { PageWatcherRepository } from '../repositories/PageWatcherRepository';
import type { RequestContext } from '../types';
import { itemTextFromInput, tokenAllowance } from './item-text';
import { writesAsPerson } from './mention';
import { loadReadablePage } from './page';
import { bindPageCommentUploadsInTx, pageCommentAttachmentsInTx } from './page-attachment';
import { emitPageMentionBells, pageMentionableAmong, type PageMentionNotice, type PageRef } from './page-mention';
import { appendAuditEntryOrQueue } from '@/lib/audit';
import { runInTenantContext, runInTenantReadContext, type PrismaTx } from '@/lib/db-context';
import { ConflictError, ValidationError, forbidden, notFound } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import type { AttachmentData } from '@/lib/files/attachments';
import type { CommentAnchor, PageCommentData, PageCommentsData } from '@/lib/pages/comments';
import type { ItemTextDocument } from '@/lib/pages/item-text';
import { tenantPagePath } from '@/lib/pages/paths';
import type { PageScope } from '@/lib/pages/types';

/** A root holds at most this many live replies; one more is refused (a delete reads them all). */
export const PAGE_COMMENT_REPLIES_MAX = 200;

// ─── Shapes ─────────────────────────────────────────────────────────────

function parseStored(bodyJson: string | null): ItemTextDocument {
    if (bodyJson) {
        try {
            const doc = JSON.parse(bodyJson) as ItemTextDocument;
            if (doc && doc.type === 'doc' && Array.isArray(doc.content)) return doc;
        } catch {
            // A row the validator wrote always parses; anything else shows as empty.
        }
    }
    return { type: 'doc', content: [] };
}

function toDto(ctx: RequestContext, row: PageCommentRow, mentions: readonly string[], attachments: readonly AttachmentData[] = []): PageCommentData {
    const anchor: CommentAnchor | null = row.anchorFrom && row.anchorTo ? { from: row.anchorFrom, to: row.anchorTo } : null;
    return {
        id: row.id,
        pageId: row.pageId ?? '',
        parentCommentId: row.parentCommentId,
        authorUserId: row.authorUserId,
        body: parseStored(row.bodyJson),
        mentions: [...mentions].sort(),
        anchor,
        resolvedAt: row.resolvedAt?.toISOString() ?? null,
        resolvedByUserId: row.resolvedByUserId,
        editedAt: row.editedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        affordances: { edit: mayEditComment(ctx, row), deleteBasis: commentDeleteBasis(ctx, row) },
        attachments: [...attachments],
    };
}

function pageRefOf(page: { id: string; projectId: string | null; title: string }): PageRef {
    return { id: page.id, projectId: page.projectId, title: page.title };
}

/**
 * The sanitised document and its projection, or a 400 naming the path; an
 * empty comment is refused. From 4.1g a plain string is accepted too and
 * converted by its lines (decision 372), its `<@userId>` tokens naming people
 * only for a person's own write (decision 374).
 */
function cleanDocument(ctx: RequestContext, raw: unknown): { document: ItemTextDocument; plainText: string; mentionIds: string[] } {
    const text = itemTextFromInput(raw, { field: 'comment', mentions: tokenAllowance(writesAsPerson(ctx)) });
    if (!text) throw new ValidationError('A comment needs some text.', { reason: 'COMMENT_EMPTY' });
    // The ids come from the sanitised document, never from the request (one grammar: `mentionIdsOf`).
    return { document: text.document, plainText: text.plainText, mentionIds: text.mentionIds };
}

function refuseArchived(): never {
    throw new ConflictError('The project is archived; unarchive it to comment on its pages.', { reason: 'PROJECT_ARCHIVED' });
}

function commentNotFound(): never {
    throw notFound('Comment not found', { reason: 'COMMENT_NOT_FOUND' });
}

/** A refusal past the route's key, audited as the item comments' are (decision 53). */
async function refuseComment(ctx: RequestContext, commentId: string, verb: 'edit' | 'delete', message: string): Promise<never> {
    await appendAuditEntryOrQueue({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        actorType: ctx.apiKeyId ? 'API_KEY' : 'USER',
        entity: 'Comment',
        entityId: commentId,
        action: 'AUTHZ_DENIED',
        details: `Page comment ${verb} refused`,
        detailsJson: {
            category: 'access',
            event: 'authz_denied',
            reason: verb === 'edit' ? 'COMMENT_EDIT_AUTHOR_ONLY' : 'COMMENT_DELETE_AUTHOR_OR_ADMIN',
            role: ctx.role,
        },
        requestId: ctx.requestId,
        metadataJson: { role: ctx.role, verb, parent: 'page' },
    });
    throw forbidden(message);
}

/** The page, readable and writable for a comment: a deleted or invisible one is a 404, an archived project's a 409. */
async function loadCommentablePage(db: PrismaTx, ctx: RequestContext, pageId: string): Promise<{ page: PageRef; scope: PageScope; kind: string }> {
    const { page, scope } = await loadReadablePage(db, ctx, await visibleProjects(ctx, db), pageId);
    if (scope.kind === 'project' && scope.archived) refuseArchived();
    return { page: pageRefOf(page), scope, kind: page.kind };
}

// ─── Mentions and watchers (in the write's transaction) ─────────────────

interface Effects {
    /** The newly mentioned, for the `PAGE_MENTIONED` bell. */
    mention: PageMentionNotice | null;
}

/**
 * Bring one page comment's `Mention` rows to what its document names, as
 * the author's own write (decision 129): new people recorded when each may
 * be mentioned on the page, the rows of people it no longer names removed.
 * The newly mentioned (never the author) and the author watch the page
 * (decision 364). The people are read `FOR KEY SHARE` before any row names
 * them (Hardening H2, issue #109).
 */
async function recordCommentEffectsInTx(
    db: PrismaTx,
    ctx: RequestContext,
    page: PageRef,
    commentId: string,
    named: readonly string[],
    opts: { authorWatches: boolean },
): Promise<Effects> {
    if (!writesAsPerson(ctx)) return { mention: null };
    const recorded = await MentionRepository.listForPageComment(db, ctx, page.id, commentId);
    const namedSet = new Set(named);
    const dropped = [...recorded].filter((id) => !namedSet.has(id)).sort();
    if (dropped.length > 0) {
        await MentionRepository.removeForPageComment(db, ctx, page.id, commentId, dropped);
        await logEvent(db, ctx, {
            action: 'PAGE_MENTIONS_REMOVED',
            entityType: 'Page',
            entityId: page.id,
            details: `Removed ${dropped.length === 1 ? 'a mention' : `${dropped.length} mentions`} from a comment on the page ${page.title}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'Mention', operation: 'deleted', summary: 'page comment' },
            metadata: { commentId, mentionedUserIds: dropped },
        });
    }

    const fresh = [...namedSet].filter((id) => !recorded.has(id));
    const lockIds = [...new Set([...fresh, ...(opts.authorWatches ? [ctx.userId] : [])])];
    const present = lockIds.length > 0 ? await MembershipRepository.lockActiveUserIds(db, ctx, lockIds) : new Set<string>();
    const candidates = fresh.filter((id) => present.has(id));
    const allowed = candidates.length > 0 ? [...(await pageMentionableAmong(db, ctx, page.projectId, candidates))].sort() : [];
    if (allowed.length > 0) {
        await MentionRepository.addForPageComment(db, ctx, page.id, commentId, allowed);
        await logEvent(db, ctx, {
            action: 'PAGE_MENTIONED',
            entityType: 'Page',
            entityId: page.id,
            details: `Mentioned ${allowed.length === 1 ? 'a person' : `${allowed.length} people`} in a comment on the page ${page.title}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'Mention', operation: 'created', summary: 'page comment' },
            metadata: { commentId, mentionedUserIds: allowed },
        });
    }

    const mentioned = allowed.filter((id) => id !== ctx.userId);
    const watchers = [...(opts.authorWatches && present.has(ctx.userId) ? [ctx.userId] : []), ...mentioned];
    const watching = await PageWatcherRepository.addMany(db, ctx, page.id, watchers);
    for (const userId of watching) {
        const self = userId === ctx.userId;
        await logEvent(db, ctx, {
            action: 'PAGE_WATCHER_ADDED',
            entityType: 'Page',
            entityId: page.id,
            details: `Watching the page ${page.title} (${self ? 'commented' : 'mentioned'})`,
            detailsJson: {
                category: 'relationship',
                operation: 'linked',
                sourceEntity: 'Page',
                sourceId: page.id,
                targetEntity: 'TenantMembership',
                targetId: userId,
                relation: 'watcher',
            },
            metadata: { watcherUserId: userId, self, reason: self ? 'commented' : 'mentioned' },
        });
    }
    return { mention: mentioned.length > 0 ? { author: ctx, userIds: mentioned } : null };
}

/**
 * The page's watchers to ring for a new comment: those who may still read the
 * page, never the author, never those this comment just mentioned (they hear
 * of it through `PAGE_MENTIONED`).
 */
async function commentRecipientsInTx(db: PrismaTx, ctx: RequestContext, page: PageRef, skip: ReadonlySet<string>): Promise<string[]> {
    const watchers = (await PageWatcherRepository.listUserIds(db, ctx, page.id)).filter((id) => id !== ctx.userId && !skip.has(id));
    if (watchers.length === 0) return [];
    return [...(await pageMentionableAmong(db, ctx, page.projectId, watchers))].sort();
}

/** The bells after the commit. Never throws: a failed bell is logged, the comment stands. */
async function emitCommentBells(ctx: RequestContext, page: PageRef, comment: { id: string; reply: boolean }, effects: Effects, recipients: readonly string[]): Promise<void> {
    if (effects.mention) await emitPageMentionBells(page, effects.mention);
    if (recipients.length === 0 || !ctx.tenantSlug) return;
    const tenantSlug = ctx.tenantSlug;
    try {
        await runInTenantContext(ctx, async (db) => {
            const contacts = await MembershipRepository.contactsOf(db, [ctx.userId]);
            await createPageCommentNotifications(db, recipients, {
                tenantId: ctx.tenantId,
                pageId: page.id,
                pageTitle: page.title,
                commentId: comment.id,
                reply: comment.reply,
                linkUrl: `${tenantPagePath(tenantSlug, page.id)}?comment=${encodeURIComponent(comment.id)}`,
                commentedByName: contacts[0]?.name ?? undefined,
            });
        });
    } catch (err) {
        logger.error('page comment bells failed', { component: 'notifications', pageId: page.id, error: err instanceof Error ? err.message : String(err) });
    }
}

// ─── Reads ──────────────────────────────────────────────────────────────

/** A page's live comments, oldest first, with their recorded mentions and what the caller may do. */
export async function listPageComments(ctx: RequestContext, pageId: string): Promise<PageCommentsData> {
    assertCanReadPages(ctx);
    return runInTenantReadContext(ctx, async (db) => {
        const { page, scope } = await loadReadablePage(db, ctx, await visibleProjects(ctx, db), pageId);
        const rows = await PageCommentRepository.listForPage(db, ctx, page.id, PAGE_COMMENTS_MAX + 1);
        const shown = rows.slice(0, PAGE_COMMENTS_MAX);
        const mentionRows = await MentionRepository.listForPageComments(db, ctx, page.id, shown.map((r) => r.id));
        const byComment = new Map<string, string[]>();
        for (const m of mentionRows) {
            if (!m.commentId) continue;
            const list = byComment.get(m.commentId) ?? [];
            list.push(m.mentionedUserId);
            byComment.set(m.commentId, list);
        }
        const archived = scope.kind === 'project' && scope.archived;
        // The comments' files (4.4c): one read for the whole panel.
        const files = await pageCommentAttachmentsInTx(db, ctx, { id: page.id, archived }, shown);
        return {
            comments: shown.map((r) => toDto(ctx, r, byComment.get(r.id) ?? [], files.get(r.id) ?? [])),
            truncated: rows.length > PAGE_COMMENTS_MAX,
            mayComment: !archived && mayCommentOnPages(ctx),
            anchors: page.kind === 'TEXT',
        };
    });
}

// ─── Writes ─────────────────────────────────────────────────────────────

export interface AddPageCommentInput {
    body: unknown;
    parentCommentId?: string | null;
    anchor?: CommentAnchor | null;
    /** The caller's finished uploads attached while writing it (4.4c). */
    uploadIds?: readonly string[];
}

/** Add a comment or a reply to a page. */
export async function addPageComment(ctx: RequestContext, pageId: string, input: AddPageCommentInput): Promise<PageCommentData> {
    assertCanCommentOnPages(ctx);
    const text = cleanDocument(ctx, input.body);
    const parentCommentId = input.parentCommentId ?? null;
    const anchor = parentCommentId ? null : (input.anchor ?? null);
    const outcome = await runInTenantContext(ctx, async (db) => {
        const { page, kind } = await loadCommentablePage(db, ctx, pageId);
        if (anchor && kind !== 'TEXT') {
            throw new ValidationError('A comment on a canvas is on the whole canvas.', { reason: 'ANCHOR_NOT_TEXT' });
        }
        if (parentCommentId) {
            // The root, locked: its delete takes its replies, so the two meet in order.
            const root = await PageCommentRepository.lock(db, ctx, page.id, parentCommentId);
            if (!root) throw notFound('The comment you are replying to was not found', { reason: 'COMMENT_NOT_FOUND' });
            if (root.parentCommentId !== null) {
                throw new ValidationError('Reply to the conversation, not to a reply.', { reason: 'REPLY_TO_REPLY' });
            }
            const replies = await PageCommentRepository.liveReplyIds(db, ctx, page.id, root.id, PAGE_COMMENT_REPLIES_MAX);
            if (replies.length >= PAGE_COMMENT_REPLIES_MAX) {
                throw new ConflictError(`A conversation holds at most ${PAGE_COMMENT_REPLIES_MAX} replies.`, { reason: 'REPLIES_FULL' });
            }
        }
        const row = await PageCommentRepository.create(db, ctx, {
            pageId: page.id,
            parentCommentId,
            body: text.plainText,
            bodyJson: JSON.stringify(text.document),
            anchor,
        });
        // Its search vector, in the comment's transaction (4.1f, decision 347).
        await PageSearchVectorRepository.replaceForSource(db, ctx, { pageId: page.id, commentId: row.id }, text.plainText);
        await logEvent(db, ctx, {
            action: 'PAGE_COMMENT_ADDED',
            entityType: 'Comment',
            entityId: row.id,
            details: parentCommentId ? `Replied to a comment on the page ${page.title}` : `Commented on the page ${page.title}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'Comment', operation: 'created', summary: parentCommentId ? 'page reply' : 'page comment' },
            metadata: { pageId: page.id, parentCommentId, anchored: anchor !== null },
        });
        await emitPageEvent(ctx, db, 'PAGE_COMMENT_ADDED', { id: page.id, projectId: page.projectId, kind: kind === 'CANVAS' ? 'CANVAS' : 'TEXT' }, `${row.id}:added`, { commentId: row.id, authorUserId: ctx.userId });
        const effects = await recordCommentEffectsInTx(db, ctx, page, row.id, text.mentionIds, { authorWatches: true });
        const skip = new Set(effects.mention?.userIds ?? []);
        const recipients = await commentRecipientsInTx(db, ctx, page, skip);
        const mentions = [...(await MentionRepository.listForPageComment(db, ctx, page.id, row.id))];
        // Its files (4.4c): the drafts the request names, bound in the comment's transaction.
        const bound = await bindPageCommentUploadsInTx(db, ctx, page.id, row.id, input.uploadIds ?? []);
        const files = bound.length > 0 ? ((await pageCommentAttachmentsInTx(db, ctx, { id: page.id, archived: false }, [row])).get(row.id) ?? []) : [];
        return { page, row, effects, recipients, mentions, files };
    });
    await emitCommentBells(ctx, outcome.page, { id: outcome.row.id, reply: parentCommentId !== null }, outcome.effects, outcome.recipients);
    return toDto(ctx, outcome.row, outcome.mentions, outcome.files);
}

/** Change a comment's text: its author only (decision 53). */
export async function editPageComment(ctx: RequestContext, pageId: string, commentId: string, input: { body: unknown }): Promise<PageCommentData> {
    assertCanCommentOnPages(ctx);
    const text = cleanDocument(ctx, input.body);
    const outcome = await runInTenantContext(ctx, async (db) => {
        const { page } = await loadCommentablePage(db, ctx, pageId);
        const locked = await PageCommentRepository.lock(db, ctx, page.id, commentId);
        if (!locked) commentNotFound();
        if (!mayEditComment(ctx, locked)) {
            await refuseComment(ctx, commentId, 'edit', 'Only the comment\'s author can change it.');
        }
        await PageCommentRepository.edit(db, ctx, page.id, commentId, { body: text.plainText, bodyJson: JSON.stringify(text.document) });
        await PageSearchVectorRepository.replaceForSource(db, ctx, { pageId: page.id, commentId }, text.plainText);
        await logEvent(db, ctx, {
            action: 'PAGE_COMMENT_EDITED',
            entityType: 'Comment',
            entityId: commentId,
            details: `Changed a comment on the page ${page.title}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'Comment', operation: 'updated', summary: 'page comment' },
            metadata: { pageId: page.id },
        });
        const effects = await recordCommentEffectsInTx(db, ctx, page, commentId, text.mentionIds, { authorWatches: false });
        const row = await PageCommentRepository.get(db, ctx, page.id, commentId);
        if (!row) commentNotFound();
        const mentions = [...(await MentionRepository.listForPageComment(db, ctx, page.id, commentId))];
        const files = (await pageCommentAttachmentsInTx(db, ctx, { id: page.id, archived: false }, [row])).get(row.id) ?? [];
        return { page, row, effects, mentions, files };
    });
    // An edit rings only the people it newly mentions; the watchers heard of the comment when it was added.
    if (outcome.effects.mention) await emitPageMentionBells(outcome.page, outcome.effects.mention);
    return toDto(ctx, outcome.row, outcome.mentions, outcome.files);
}

/**
 * Delete a comment: its author, or a workspace admin moderating (decision
 * 53). A root takes its replies with it, in this transaction; a deleted
 * comment mentions nobody (its rows go), and its text stays until the
 * page's purge.
 */
export async function deletePageComment(ctx: RequestContext, pageId: string, commentId: string): Promise<{ deleted: true; basis: 'author' | 'moderation'; replies: number }> {
    assertCanCommentOnPages(ctx);
    return runInTenantContext(ctx, async (db) => {
        const { page } = await loadCommentablePage(db, ctx, pageId);
        const locked = await PageCommentRepository.lock(db, ctx, page.id, commentId);
        if (!locked) commentNotFound();
        const basis = commentDeleteBasis(ctx, locked);
        if (!basis) {
            await refuseComment(ctx, commentId, 'delete', 'Only the comment\'s author or a workspace admin can delete it.');
        }
        const replies = locked.parentCommentId === null ? await PageCommentRepository.liveReplyIds(db, ctx, page.id, commentId, PAGE_COMMENT_REPLIES_MAX + 1) : [];
        const ids = [commentId, ...replies];
        await PageCommentRepository.softDelete(db, ctx, page.id, ids);
        await MentionRepository.removeForPageComments(db, ctx, page.id, ids);
        await PageSearchVectorRepository.removeForComments(db, ctx, page.id, ids);
        // The comments' files go with them, under one group (the attachment purge then removes them).
        await FileRepository.softDeletePageCommentAttachments(db, ctx, page.id, ids, new Date(), crypto.randomUUID());
        const moderation = basis === 'moderation';
        await logEvent(db, ctx, {
            action: moderation ? 'COMMENT_MODERATED' : 'PAGE_COMMENT_DELETED',
            entityType: 'Comment',
            entityId: commentId,
            details: moderation ? `Deleted another member's comment on the page ${page.title} (moderation)` : `Deleted a comment on the page ${page.title}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'Comment', operation: 'deleted', summary: moderation ? 'moderation' : 'author' },
            metadata: { pageId: page.id, basis, authorUserId: locked.authorUserId, replyIds: replies },
        });
        return { deleted: true as const, basis: basis as 'author' | 'moderation', replies: replies.length };
    });
}

/** Resolve or reopen a conversation: anyone who may comment on the page (decision 355); a root only. */
export async function resolvePageComment(ctx: RequestContext, pageId: string, commentId: string, resolved: boolean): Promise<PageCommentData> {
    assertCanCommentOnPages(ctx);
    return runInTenantContext(ctx, async (db) => {
        const { page } = await loadCommentablePage(db, ctx, pageId);
        const locked = await PageCommentRepository.lock(db, ctx, page.id, commentId);
        if (!locked) commentNotFound();
        if (locked.parentCommentId !== null) {
            throw new ValidationError('Resolve the conversation, not a reply.', { reason: 'RESOLVE_REPLY' });
        }
        const changed = await PageCommentRepository.setResolved(db, ctx, page.id, commentId, resolved);
        if (changed) {
            await logEvent(db, ctx, {
                action: resolved ? 'PAGE_COMMENT_RESOLVED' : 'PAGE_COMMENT_REOPENED',
                entityType: 'Comment',
                entityId: commentId,
                details: `${resolved ? 'Resolved' : 'Reopened'} a comment on the page ${page.title}`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'Comment', operation: 'updated', summary: resolved ? 'resolved' : 'reopened' },
                metadata: { pageId: page.id },
            });
        }
        const row = await PageCommentRepository.get(db, ctx, page.id, commentId);
        if (!row) commentNotFound();
        const mentions = [...(await MentionRepository.listForPageComment(db, ctx, page.id, commentId))];
        const files = (await pageCommentAttachmentsInTx(db, ctx, { id: page.id, archived: false }, [row])).get(row.id) ?? [];
        return toDto(ctx, row, mentions, files);
    });
}
