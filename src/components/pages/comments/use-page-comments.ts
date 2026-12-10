'use client';

/**
 * A page's comments: the read and the writes (sub-phase 4.1d; docs/pages.md,
 * "Comments"; owner decisions 355 and 356).
 *
 * One read, `GET /pages/:id/comments`, through `use-tenant-swr.ts`; every
 * write through `apiSend` at the routes' own paths, then the read again. A
 * delete (a comment, or a root with its replies) goes through the undo toast:
 * the conversation is hidden at once and the DELETE is sent when the window
 * closes (`tests/guards/undo-toast-coverage.test.ts`). Loaded with the
 * comments panel, on demand (decision 481).
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useMemo } from 'react';

import { useLiveRevalidate } from '@/components/live/live-updates';
import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import { apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import type { ItemTextDocument } from '@/lib/pages/item-text';
import type { CommentAnchor, PageCommentData, PageCommentsData } from '@/lib/pages/comments';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

import { pageRefusal } from '../use-pages';

export const PAGE_COMMENT_PATHS = {
    list: (pageId: string) => `/pages/${encodeURIComponent(pageId)}/comments`,
    one: (pageId: string, commentId: string) => `/pages/${encodeURIComponent(pageId)}/comments/${encodeURIComponent(commentId)}`,
    resolution: (pageId: string, commentId: string) => `/pages/${encodeURIComponent(pageId)}/comments/${encodeURIComponent(commentId)}/resolution`,
} as const;

const COMMENT_KINDS = ['page'] as const;

/**
 * An open comments panel's read, re-read when the page's comments change
 * (4.3b; owner decision 487: a `page` notice of op `comments`).
 */
export function usePageComments(pageId: string) {
    const path = PAGE_COMMENT_PATHS.list(pageId);
    useLiveRevalidate(COMMENT_KINDS, (notice) => (notice.kind === 'page' && (notice.op === 'comments' || notice.op === 'attachments') && notice.pageId === pageId ? [`${path}$`] : null));
    return useTenantSWR<PageCommentsData>(path);
}

export interface NewPageComment {
    body: ItemTextDocument;
    parentCommentId?: string;
    anchor?: CommentAnchor;
    /** The files drafted for this comment (4.4c): the caller's own finished uploads on this page. */
    uploadIds?: string[];
}

export function usePageCommentWrites(pageId: string) {
    const apiUrl = useTenantApiUrl();
    // The panel's own read hears the notices; the writes only re-read it.
    const { mutate } = useTenantSWR<PageCommentsData>(PAGE_COMMENT_PATHS.list(pageId));
    const triggerUndo = useToastWithUndo();
    const toast = useToast();
    const t = useTranslations('pages.comments');

    const reread = useCallback(() => mutate(), [mutate]);

    const remove = useCallback(
        (comment: Pick<PageCommentData, 'id' | 'parentCommentId'>) => {
            // Hidden at once; the DELETE is sent only when the window closes.
            void mutate(
                (current) =>
                    current && {
                        ...current,
                        comments: current.comments.filter((c) => c.id !== comment.id && c.parentCommentId !== comment.id),
                    },
                { revalidate: false },
            );
            triggerUndo({
                message: comment.parentCommentId ? t('replyDeleted') : t('deleted'),
                undoMessage: t('undo'),
                action: () => apiSend('DELETE', apiUrl(PAGE_COMMENT_PATHS.one(pageId, comment.id))),
                onCommit: () => void reread(),
                onUndo: () => void reread(),
                onError: (err) => {
                    void reread();
                    toast.error(pageRefusal(err, t('failed')));
                },
            });
        },
        [apiUrl, mutate, pageId, reread, t, toast, triggerUndo],
    );

    return useMemo(
        () => ({
            reread,
            remove,
            add: async (input: NewPageComment) => {
                const created = await apiSend<PageCommentData>('POST', apiUrl(PAGE_COMMENT_PATHS.list(pageId)), input);
                await reread();
                return created;
            },
            edit: async (commentId: string, body: ItemTextDocument) => {
                const edited = await apiSend<PageCommentData>('PATCH', apiUrl(PAGE_COMMENT_PATHS.one(pageId, commentId)), { body });
                await reread();
                return edited;
            },
            resolve: async (commentId: string, resolved: boolean) => {
                await apiSend('PUT', apiUrl(PAGE_COMMENT_PATHS.resolution(pageId, commentId)), { resolved });
                await reread();
            },
        }),
        [apiUrl, pageId, remove, reread],
    );
}
