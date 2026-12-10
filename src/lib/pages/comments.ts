/**
 * Page comments' client-safe shapes and limits (sub-phase 4.1d; docs/pages.md,
 * "Comments"; owner decisions 355 and 356). Written fresh for Islestone.
 */
import type { ItemTextDocument } from './item-text';
import type { AttachmentData } from '@/lib/files/attachments';

/**
 * A comment anchor's half: one Yjs relative position, base64 (decision 355),
 * at most `COMMENT_ANCHOR_MAX` characters. The CHECK `Comment_anchor_shape`
 * holds the same pattern and length.
 */
export const COMMENT_ANCHOR_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
export const COMMENT_ANCHOR_MAX = 512;

/** The text range a root comment is on: two relative positions, or none (the whole page). */
export interface CommentAnchor {
    from: string;
    to: string;
}

/** Who may delete a comment, and why: its author, or a workspace admin moderating (decision 53). */
export type PageCommentDeleteBasis = 'author' | 'moderation';

export interface PageCommentData {
    id: string;
    pageId: string;
    /** The root it replies to; null: a root comment. */
    parentCommentId: string | null;
    authorUserId: string;
    /** The validated item-text document. */
    body: ItemTextDocument;
    /** The people the comment's recorded mentions name (a chip shows only for these). */
    mentions: string[];
    /** Roots only; null: on the whole page. */
    anchor: CommentAnchor | null;
    /** Roots only. */
    resolvedAt: string | null;
    resolvedByUserId: string | null;
    editedAt: string | null;
    createdAt: string;
    /** What the caller may do to this comment, asked on the server. */
    affordances: { edit: boolean; deleteBasis: PageCommentDeleteBasis | null };
    /** The comment's files (4.4c), each removable by its author. */
    attachments: AttachmentData[];
}

export interface PageCommentsData {
    comments: PageCommentData[];
    /** The page holds more live comments than were read (`PAGE_COMMENTS_MAX`). */
    truncated: boolean;
    /** Whether the caller may comment, reply, resolve and reopen here. */
    mayComment: boolean;
    /** Whether a comment here may be anchored to text (a text page; a canvas takes whole-page comments only). */
    anchors: boolean;
}

/** A root and its replies, oldest first: how the panel shows a conversation. */
export interface PageCommentConversation {
    root: PageCommentData;
    replies: PageCommentData[];
}

/**
 * Group a page's comments into conversations, oldest root first; a reply
 * whose root was not read (past the bound) is left out.
 */
export function conversationsOf(comments: readonly PageCommentData[]): PageCommentConversation[] {
    const byRoot = new Map<string, PageCommentConversation>();
    const out: PageCommentConversation[] = [];
    for (const c of comments) {
        if (c.parentCommentId !== null) continue;
        const conv = { root: c, replies: [] };
        byRoot.set(c.id, conv);
        out.push(conv);
    }
    for (const c of comments) {
        if (c.parentCommentId === null) continue;
        byRoot.get(c.parentCommentId)?.replies.push(c);
    }
    return out;
}
