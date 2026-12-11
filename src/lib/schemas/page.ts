/**
 * Request schemas for pages (sub-phase 4.1a; docs/pages.md). The usecases
 * sanitise and check what these let through (lengths after sanitising, the
 * tree's rules under the page-tree lock).
 *
 * Written fresh for Islestone.
 */
import { z } from 'zod';

import { COMMENT_ANCHOR_MAX, COMMENT_ANCHOR_PATTERN } from '@/lib/pages/comments';
import { CANVAS_PAGE_KINDS, PAGE_KINDS, PAGE_TITLE_MAX } from '@/lib/pages/types';
import { PAGE_VERSION_NAME_MAX } from '@/lib/pages/versions';

const id = z.string().min(1).max(64);

/** Where a page goes among its new siblings: after one, before one, or last. */
const placement = {
    afterId: id.nullish(),
    beforeId: id.nullish(),
};

/** Which tree a read names: `scope=workspace`, or a project. */
export const PageTreeQuerySchema = z
    .object({
        scope: z.enum(['workspace']).optional(),
        projectId: id.optional(),
        parentId: id.optional(),
        after: id.optional(),
    })
    .strict()
    .refine((q) => (q.scope === 'workspace') !== (q.projectId !== undefined), { message: 'Name the workspace or one project.' });

export const DeletedPagesQuerySchema = z
    .object({ scope: z.enum(['workspace']).optional(), projectId: id.optional() })
    .strict()
    .refine((q) => (q.scope === 'workspace') !== (q.projectId !== undefined), { message: 'Name the workspace or one project.' });

export const CreatePageSchema = z
    .object({
        /** null: a workspace page. */
        projectId: id.nullable(),
        parentId: id.nullish(),
        title: z.string().max(PAGE_TITLE_MAX * 2).optional(),
        /** A text page (the default) or a canvas (sub-phase 4.2a, decision 376); never changed after. */
        kind: z.enum(PAGE_KINDS).optional(),
        /** A canvas's kind (sub-phase 4.6a, decision 401): a whiteboard (the default) or an electrical design; only on a canvas. */
        canvasKind: z.enum(CANVAS_PAGE_KINDS).optional(),
        ...placement,
    })
    .strict()
    .refine((b) => b.canvasKind === undefined || b.kind === 'CANVAS', { message: 'A canvas kind names a canvas.', path: ['canvasKind'] });

export const RenamePageSchema = z.object({ title: z.string().max(PAGE_TITLE_MAX * 2) }).strict();

export const MovePageSchema = z
    .object({
        /** The tree it goes to: null the workspace's, else a project's. */
        projectId: id.nullable(),
        /** The new parent in that tree; null: the top level. */
        parentId: id.nullable(),
        ...placement,
    })
    .strict();

export type CreatePageInput = z.infer<typeof CreatePageSchema>;
export type MovePageInput = z.infer<typeof MovePageSchema>;

export const PageSearchQuerySchema = z
    .object({ q: z.string().max(200), scope: z.enum(['workspace']).optional(), projectId: id.optional() })
    .strict()
    .refine((q) => !(q.scope === 'workspace' && q.projectId !== undefined), { message: 'Name the workspace or one project, not both.' });

// ─── Comments (sub-phase 4.1d; decisions 355 and 356) ───────────────────

const anchorHalf = z.string().max(COMMENT_ANCHOR_MAX).regex(COMMENT_ANCHOR_PATTERN);

/**
 * A comment's body (decisions 356 and 372): an item-text document, checked
 * node by node by `sanitizeRichTextDocument` in the usecase (400
 * `RICH_TEXT_INVALID` naming the path), or, from 4.1g, a plain string of at
 * most 20,000 characters, converted by its lines.
 */
const CommentBody = z.unknown().refine((v) => typeof v !== 'string' || v.length <= 20_000, { message: 'At most 20,000 characters.' });

/** A new comment or reply; a reply names its root and carries no anchor. */
export const CreatePageCommentSchema = z
    .object({
        body: CommentBody,
        parentCommentId: id.nullish(),
        anchor: z.object({ from: anchorHalf, to: anchorHalf }).strict().nullish(),
        /** The caller's finished uploads attached while writing it (4.4c). */
        uploadIds: z.array(id).max(20).optional(),
    })
    .strict()
    .refine((b) => !(b.parentCommentId && b.anchor), { message: 'A reply takes no anchor.' });

export const EditPageCommentSchema = z.object({ body: CommentBody }).strict();

export const ResolvePageCommentSchema = z.object({ resolved: z.boolean() }).strict();

/** Save a version (4.1e): an optional name, at most 120 characters after sanitising. */
export const SavePageVersionSchema = z.object({ name: z.string().max(PAGE_VERSION_NAME_MAX * 2).nullable().optional() }).strict();
