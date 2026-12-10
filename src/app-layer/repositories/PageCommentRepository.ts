/**
 * Page comments (sub-phase 4.1d; docs/pages.md, "Comments"; owner decisions
 * 355 and 356): `Comment` rows whose parent is a page (`pageId` set,
 * `workItemId` NULL). A root comment may carry an anchor (two Yjs relative
 * positions) and be resolved; a reply names its root (`parentCommentId`, one
 * level, by trigger). The text is `bodyJson`, the item-text document, and
 * `body`, its plain-text projection, both encrypted by the manifest and
 * written together. Every query filters by `tenantId` and `pageId`; the
 * caller has already read the page as readable. Every write records a
 * content-free `page` notice of op `comments` for the page (sub-phase 4.3a;
 * owner decision 487, amending 428), published after the commit.
 *
 * Written fresh for Islestone.
 */
import { pageNotices } from '@/lib/collab/notices';
import type { PrismaTx } from '@/lib/db-context';
import { recordNotice } from '@/lib/live/collector';
import { SEARCH_ROW_CAP } from '@/lib/search/query';
import { projectRowVisibilityWhere, type ProjectVisibility } from '../policies/project-visibility';
import type { RequestContext } from '../types';

type Ctx = Pick<RequestContext, 'tenantId'>;

/** A page's live comments are read at most this many (one past says there are more). */
export const PAGE_COMMENTS_MAX = 1_000;

const COMMENT_SELECT = {
    id: true,
    pageId: true,
    parentCommentId: true,
    authorUserId: true,
    bodyJson: true,
    anchorFrom: true,
    anchorTo: true,
    resolvedAt: true,
    resolvedByUserId: true,
    editedAt: true,
    createdAt: true,
} as const;

export interface PageCommentRow {
    id: string;
    pageId: string | null;
    parentCommentId: string | null;
    authorUserId: string;
    bodyJson: string | null;
    anchorFrom: string | null;
    anchorTo: string | null;
    resolvedAt: Date | null;
    resolvedByUserId: string | null;
    editedAt: Date | null;
    createdAt: Date;
}

/** The fields a lock returns: enough to decide a reply, an edit, a delete or a resolution. */
export interface LockedPageComment {
    id: string;
    parentCommentId: string | null;
    authorUserId: string;
    resolvedAt: Date | null;
}

export interface NewPageComment {
    pageId: string;
    parentCommentId: string | null;
    /** The plain-text projection. */
    body: string;
    /** The validated document, serialised. */
    bodyJson: string;
    anchor: { from: string; to: string } | null;
}

export class PageCommentRepository {
    /** A page's live comments, oldest first, at most `take`. */
    static async listForPage(db: PrismaTx, ctx: Ctx, pageId: string, take: number): Promise<PageCommentRow[]> {
        return db.comment.findMany({
            where: { tenantId: ctx.tenantId, pageId, deletedAt: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take,
            select: COMMENT_SELECT,
        });
    }

    /** One live comment of the page. */
    static async get(db: PrismaTx, ctx: Ctx, pageId: string, id: string): Promise<PageCommentRow | null> {
        return db.comment.findFirst({ where: { id, pageId, tenantId: ctx.tenantId, deletedAt: null }, select: COMMENT_SELECT });
    }

    /** Is this a live comment of the page (a read of one of its files, 4.4c)? */
    static async isLive(db: PrismaTx, ctx: Ctx, pageId: string, id: string): Promise<boolean> {
        const row = await db.comment.findFirst({ where: { tenantId: ctx.tenantId, pageId, id, deletedAt: null }, select: { id: true } });
        return row !== null;
    }

    /**
     * One live comment of the page, locked `FOR UPDATE`: a reply locks its
     * root, so a delete of the root (which deletes its replies) and the
     * reply's insert meet in order; an edit, a delete and a resolution lock
     * the comment they change.
     */
    static async lock(db: PrismaTx, ctx: Ctx, pageId: string, id: string): Promise<LockedPageComment | null> {
        const rows = await db.$queryRaw<LockedPageComment[]>`
            SELECT "id", "parentCommentId", "authorUserId", "resolvedAt" FROM "Comment"
             WHERE "tenantId" = ${ctx.tenantId} AND "pageId" = ${pageId} AND "id" = ${id} AND "deletedAt" IS NULL
             FOR UPDATE`;
        return rows[0] ?? null;
    }

    static async create(db: PrismaTx, ctx: Pick<RequestContext, 'tenantId' | 'userId'>, input: NewPageComment): Promise<PageCommentRow> {
        const row = await db.comment.create({
            data: {
                tenantId: ctx.tenantId,
                pageId: input.pageId,
                parentCommentId: input.parentCommentId,
                authorUserId: ctx.userId,
                body: input.body,
                bodyJson: input.bodyJson,
                anchorFrom: input.anchor?.from ?? null,
                anchorTo: input.anchor?.to ?? null,
            },
            select: COMMENT_SELECT,
        });
        recordNotice(db, ctx.tenantId, ...pageNotices('comments', [input.pageId]));
        return row;
    }

    /** Replace a comment's text (its author's edit); both columns together. */
    static async edit(db: PrismaTx, ctx: Ctx, pageId: string, id: string, text: { body: string; bodyJson: string }): Promise<number> {
        const { count } = await db.comment.updateMany({
            where: { id, pageId, tenantId: ctx.tenantId, deletedAt: null },
            data: { body: text.body, bodyJson: text.bodyJson, editedAt: new Date() },
        });
        if (count > 0) recordNotice(db, ctx.tenantId, ...pageNotices('comments', [pageId]));
        return count;
    }

    /** The live replies of a root (a root's delete takes them with it), at most `take`. */
    static async liveReplyIds(db: PrismaTx, ctx: Ctx, pageId: string, rootId: string, take: number): Promise<string[]> {
        const rows = await db.comment.findMany({
            where: { tenantId: ctx.tenantId, pageId, parentCommentId: rootId, deletedAt: null },
            orderBy: { id: 'asc' },
            take,
            select: { id: true },
        });
        return rows.map((r) => r.id);
    }

    /** Soft-delete the named live comments of the page; how many went. */
    static async softDelete(db: PrismaTx, ctx: Ctx, pageId: string, ids: readonly string[]): Promise<number> {
        if (ids.length === 0) return 0;
        const { count } = await db.comment.updateMany({
            where: { tenantId: ctx.tenantId, pageId, id: { in: [...ids] }, deletedAt: null },
            data: { deletedAt: new Date() },
        });
        if (count > 0) recordNotice(db, ctx.tenantId, ...pageNotices('comments', [pageId]));
        return count;
    }

    /** Resolve or reopen a live root comment; whether it changed. */
    static async setResolved(db: PrismaTx, ctx: Pick<RequestContext, 'tenantId' | 'userId'>, pageId: string, id: string, resolved: boolean): Promise<boolean> {
        const { count } = await db.comment.updateMany({
            where: { tenantId: ctx.tenantId, pageId, id, parentCommentId: null, deletedAt: null, resolvedAt: resolved ? null : { not: null } },
            data: resolved ? { resolvedAt: new Date(), resolvedByUserId: ctx.userId } : { resolvedAt: null, resolvedByUserId: null },
        });
        if (count > 0) recordNotice(db, ctx.tenantId, ...pageNotices('comments', [pageId]));
        return count > 0;
    }

    /**
     * The texts a search's comment snippets are built from (4.1f): the
     * plain-text projections of the live comments among `ids` on a live page
     * in a tree the caller reads (`PageRepository.findSearchRows`' predicate),
     * by id; decrypted by the client, never stored. Not filtered by one page:
     * a search's hits span pages.
     */
    static async searchSnippetBodies(db: PrismaTx, ctx: Ctx, v: ProjectVisibility, ids: readonly string[]): Promise<Map<string, string>> {
        if (ids.length === 0) return new Map();
        const rows = await db.comment.findMany({
            where: {
                tenantId: ctx.tenantId,
                id: { in: [...ids] },
                deletedAt: null,
                page: { deletedAt: null, OR: [{ projectId: null }, { project: projectRowVisibilityWhere(v) }] },
            },
            take: SEARCH_ROW_CAP,
            select: { id: true, body: true },
        });
        return new Map(rows.map((r) => [r.id, r.body] as const));
    }
}
