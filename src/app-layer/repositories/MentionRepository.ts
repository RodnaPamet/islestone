/**
 * `Mention` rows (sub-phase 2.7d; owner decisions 127 to 130): who a comment
 * or a work item's description mentions. The rows are the authority the
 * renderer reads, written only by `recordMentionsInTx`
 * (`src/app-layer/usecases/mention.ts`) for a person's own edit. Every query
 * filters by `tenantId`; the caller has already checked the item is visible.
 *
 * Written fresh for Islestone.
 */
import { MAX_MENTIONS_PER_TEXT } from '../domain/mention';
import type { PrismaTx } from '@/lib/db-context';
import type { RequestContext } from '../types';

/** One source: a comment, or the item's description (`commentId` null). */
export interface MentionSourceRef {
    workItemId: string;
    commentId: string | null;
}

/**
 * A bound on one source's rows: a text records at most
 * `MAX_MENTIONS_PER_TEXT`, and an edit only removes rows whose token went, so
 * a source never holds more than that many plus the ones recorded before a cap
 * change.
 */
const SOURCE_TAKE = MAX_MENTIONS_PER_TEXT * 5;

/** A page body's rows are read at most this many (the projection's own bound on people). */
export const MAX_PAGE_MENTIONS = 500;

export class MentionRepository {
    /** The people one source mentions. */
    static async listForSource(db: PrismaTx, ctx: RequestContext, source: MentionSourceRef): Promise<Set<string>> {
        const rows = await db.mention.findMany({
            where: { tenantId: ctx.tenantId, workItemId: source.workItemId, commentId: source.commentId },
            take: SOURCE_TAKE,
            select: { mentionedUserId: true },
        });
        return new Set(rows.map((r) => r.mentionedUserId));
    }

    /**
     * The rows of a page of an item's comments, in one read, for the
     * comments' chips.
     */
    static async listForComments(db: PrismaTx, ctx: RequestContext, workItemId: string, commentIds: readonly string[]) {
        if (commentIds.length === 0) return [];
        return db.mention.findMany({
            where: { tenantId: ctx.tenantId, workItemId, commentId: { in: [...commentIds] } },
            take: commentIds.length * SOURCE_TAKE,
            select: { commentId: true, mentionedUserId: true },
        });
    }

    /**
     * The rows backing the tokens of one conversion page (4.1g, decision 370):
     * the descriptions of `workItemIds` (`commentId` NULL) or the item comments
     * `commentIds`, keyed by item id or comment id. At most one page.
     */
    static async listForConversion(
        db: PrismaTx,
        ctx: RequestContext,
        sources: { workItemIds?: readonly string[]; commentIds?: readonly string[] },
    ): Promise<Map<string, Set<string>>> {
        const out = new Map<string, Set<string>>();
        const add = (key: string, userId: string) => {
            const set = out.get(key) ?? new Set<string>();
            set.add(userId);
            out.set(key, set);
        };
        const items = sources.workItemIds ?? [];
        if (items.length > 0) {
            const rows = await db.mention.findMany({
                where: { tenantId: ctx.tenantId, workItemId: { in: [...items] }, commentId: null },
                take: items.length * SOURCE_TAKE,
                select: { workItemId: true, mentionedUserId: true },
            });
            for (const r of rows) if (r.workItemId) add(r.workItemId, r.mentionedUserId);
        }
        const comments = sources.commentIds ?? [];
        if (comments.length > 0) {
            const rows = await db.mention.findMany({
                where: { tenantId: ctx.tenantId, commentId: { in: [...comments] } },
                take: comments.length * SOURCE_TAKE,
                select: { commentId: true, mentionedUserId: true },
            });
            for (const r of rows) if (r.commentId) add(r.commentId, r.mentionedUserId);
        }
        return out;
    }

    /** Record people for one source; a row already there is kept as is. */
    static async add(db: PrismaTx, ctx: RequestContext, source: MentionSourceRef, userIds: readonly string[]) {
        if (userIds.length === 0) return { count: 0 };
        return db.mention.createMany({
            data: userIds.map((mentionedUserId) => ({
                tenantId: ctx.tenantId,
                workItemId: source.workItemId,
                commentId: source.commentId,
                mentionedUserId,
                mentionedById: ctx.userId,
            })),
            skipDuplicates: true,
        });
    }

    /** Remove people from one source (their token left the text). */
    static async remove(db: PrismaTx, ctx: RequestContext, source: MentionSourceRef, userIds: readonly string[]) {
        if (userIds.length === 0) return { count: 0 };
        return db.mention.deleteMany({
            where: { tenantId: ctx.tenantId, workItemId: source.workItemId, commentId: source.commentId, mentionedUserId: { in: [...userIds] } },
        });
    }

    /** A comment's rows, when the comment is deleted (soft: its text stays for the purge). */
    static async removeForComment(db: PrismaTx, ctx: RequestContext, workItemId: string, commentId: string) {
        return db.mention.deleteMany({ where: { tenantId: ctx.tenantId, workItemId, commentId } });
    }

    // ─── A page's body (4.1c, decision 354): `pageId` set, `commentId` NULL ───

    /** The people a page's body mentions (at most `MAX_PAGE_MENTIONS`). */
    static async listForPage(db: PrismaTx, ctx: RequestContext, pageId: string): Promise<Set<string>> {
        const rows = await db.mention.findMany({
            where: { tenantId: ctx.tenantId, pageId, commentId: null },
            take: MAX_PAGE_MENTIONS,
            select: { mentionedUserId: true },
        });
        return new Set(rows.map((r) => r.mentionedUserId));
    }

    /** Record people for a page's body, as `ctx`'s person; a row already there is kept. */
    static async addForPage(db: PrismaTx, ctx: RequestContext, pageId: string, userIds: readonly string[]) {
        if (userIds.length === 0) return { count: 0 };
        return db.mention.createMany({
            data: userIds.map((mentionedUserId) => ({ tenantId: ctx.tenantId, pageId, commentId: null, mentionedUserId, mentionedById: ctx.userId })),
            skipDuplicates: true,
        });
    }

    /** Remove people from a page's body (their node left the page). */
    static async removeForPage(db: PrismaTx, ctx: RequestContext, pageId: string, userIds: readonly string[]) {
        if (userIds.length === 0) return { count: 0 };
        return db.mention.deleteMany({ where: { tenantId: ctx.tenantId, pageId, commentId: null, mentionedUserId: { in: [...userIds] } } });
    }

    // ─── A page comment (4.1d, decision 356): `pageId` and `commentId` set ───

    /** The people one page comment mentions. */
    static async listForPageComment(db: PrismaTx, ctx: RequestContext, pageId: string, commentId: string): Promise<Set<string>> {
        const rows = await db.mention.findMany({
            where: { tenantId: ctx.tenantId, pageId, commentId },
            take: SOURCE_TAKE,
            select: { mentionedUserId: true },
        });
        return new Set(rows.map((r) => r.mentionedUserId));
    }

    /** The rows of a page's comments, in one read, for the comments' chips. */
    static async listForPageComments(db: PrismaTx, ctx: RequestContext, pageId: string, commentIds: readonly string[]) {
        if (commentIds.length === 0) return [];
        return db.mention.findMany({
            where: { tenantId: ctx.tenantId, pageId, commentId: { in: [...commentIds] } },
            take: commentIds.length * SOURCE_TAKE,
            select: { commentId: true, mentionedUserId: true },
        });
    }

    /** Record people for one page comment, as `ctx`'s person; a row already there is kept. */
    static async addForPageComment(db: PrismaTx, ctx: RequestContext, pageId: string, commentId: string, userIds: readonly string[]) {
        if (userIds.length === 0) return { count: 0 };
        return db.mention.createMany({
            data: userIds.map((mentionedUserId) => ({ tenantId: ctx.tenantId, pageId, commentId, mentionedUserId, mentionedById: ctx.userId })),
            skipDuplicates: true,
        });
    }

    /** Remove people from one page comment (their node left its text). */
    static async removeForPageComment(db: PrismaTx, ctx: RequestContext, pageId: string, commentId: string, userIds: readonly string[]) {
        if (userIds.length === 0) return { count: 0 };
        return db.mention.deleteMany({ where: { tenantId: ctx.tenantId, pageId, commentId, mentionedUserId: { in: [...userIds] } } });
    }

    /** The rows of deleted page comments (a deleted comment mentions nobody). */
    static async removeForPageComments(db: PrismaTx, ctx: RequestContext, pageId: string, commentIds: readonly string[]) {
        if (commentIds.length === 0) return { count: 0 };
        return db.mention.deleteMany({ where: { tenantId: ctx.tenantId, pageId, commentId: { in: [...commentIds] } } });
    }
}
