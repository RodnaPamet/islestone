'use client';

/**
 * The pages' reads and writes (sub-phase 4.1a; docs/pages.md): a tree's
 * children, a page with its breadcrumb, a tree's Deleted list and the title
 * search, read through `use-tenant-swr.ts` at the routes' own paths; writes
 * through `apiSend`, then every pages read is read again. A rename sends the
 * version it was based on (`If-Match`). Deleting a page goes through the
 * undo toast (`tests/guards/undo-toast-coverage.test.ts`): the DELETE is sent
 * when the window closes.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useMemo } from 'react';
import { useSWRConfig } from 'swr';

import { useLiveRevalidate } from '@/components/live/live-updates';
import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import { ApiClientError, apiSend } from '@/lib/data/api-client';
import { pageOpTouchesAccess, type ChangeNotice } from '@/lib/live/notice-schema';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import type { DeletedPageData, PageChildren, PageData, PageDetail, PageKind, PageTreeKey, PageWatchData } from '@/lib/pages/types';

export type { PageTreeKey };

const treeQuery = (tree: PageTreeKey): string => (tree.kind === 'workspace' ? 'scope=workspace' : `projectId=${encodeURIComponent(tree.projectId)}`);

export const PAGE_PATHS = {
    root: '/pages',
    children: (tree: PageTreeKey, parentId?: string | null, after?: string | null) =>
        `/pages?${treeQuery(tree)}${parentId ? `&parentId=${encodeURIComponent(parentId)}` : ''}${after ? `&after=${encodeURIComponent(after)}` : ''}`,
    one: (id: string) => `/pages/${encodeURIComponent(id)}`,
    move: (id: string) => `/pages/${encodeURIComponent(id)}/move`,
    restore: (id: string) => `/pages/${encodeURIComponent(id)}/restore`,
    deleted: (tree: PageTreeKey) => `/pages/deleted?${treeQuery(tree)}`,
    search: (q: string, tree?: PageTreeKey) => `/pages/search?q=${encodeURIComponent(q)}${tree ? `&${treeQuery(tree)}` : ''}`,
    /** 4.1c: watching a page (the chips' reads are `editor/use-page-references.ts`, loaded with the editor). */
    watch: (id: string) => `/pages/${encodeURIComponent(id)}/watch`,
} as const;

/** Whether the caller watches a page, and watching or stopping (4.1c, decision 364). */
export function usePageWatch(pageId: string) {
    const apiUrl = useTenantApiUrl();
    const { data, mutate, isLoading } = useTenantSWR<PageWatchData>(PAGE_PATHS.watch(pageId));
    const toggle = useCallback(
        async (watch: boolean) => {
            const next = await apiSend<PageWatchData>(watch ? 'PUT' : 'DELETE', apiUrl(PAGE_PATHS.watch(pageId)));
            await mutate(next, { revalidate: false });
            return next;
        },
        [apiUrl, mutate, pageId],
    );
    return { data, isLoading, toggle };
}

/** Does a `pageTree` notice name this tree (none: the workspace's)? */
export function pageTreeNoticeNames(notice: ChangeNotice, tree: PageTreeKey): boolean {
    if (notice.kind !== 'pageTree') return false;
    return tree.kind === 'workspace' ? notice.projectId === undefined : notice.projectId === tree.projectId;
}

/** The pages notices a tree's reads re-read on (4.3b, decision 429). */
const TREE_KINDS = ['pageTree'] as const;
const PAGE_KINDS = ['page', 'pageTree'] as const;

/** A tree's children, re-read when the tree changes (4.3b). */
export function usePageChildren(tree: PageTreeKey, parentId: string | null, opts: { fallback?: PageChildren; after?: string | null } = {}) {
    const path = PAGE_PATHS.children(tree, parentId, opts.after);
    useLiveRevalidate(TREE_KINDS, (notice) => (pageTreeNoticeNames(notice, tree) ? [`${path}$`] : null));
    return useTenantSWR<PageChildren>(path, opts.fallback ? { fallbackData: opts.fallback } : {});
}

/**
 * A page with its breadcrumb, re-read when it is deleted, moved or changes
 * tree, and when its tree changes (a rename of it or an ancestor). Its
 * comments re-read in their own panel; its content is the editor's.
 */
export function usePage(id: string, fallback?: PageDetail) {
    const path = PAGE_PATHS.one(id);
    const read = useTenantSWR<PageDetail>(path, fallback ? { fallbackData: fallback } : {});
    const scope = read.data?.scope;
    useLiveRevalidate(PAGE_KINDS, (notice) => {
        if (notice.kind === 'page') return notice.pageId === id && pageOpTouchesAccess(notice.op) ? [`${path}$`] : null;
        if (!scope) return null;
        return pageTreeNoticeNames(notice, scope.kind === 'workspace' ? { kind: 'workspace' } : { kind: 'project', projectId: scope.projectId }) ? [`${path}$`] : null;
    });
    return read;
}

/** A tree's Deleted list, re-read when the tree changes (4.3b). */
export function useDeletedPages(tree: PageTreeKey, enabled: boolean) {
    const path = PAGE_PATHS.deleted(tree);
    useLiveRevalidate(enabled ? TREE_KINDS : [], (notice) => (pageTreeNoticeNames(notice, tree) ? [`${path}$`] : null));
    return useTenantSWR<{ pages: DeletedPageData[] }>(enabled ? path : null);
}

export const usePageSearch = (q: string, tree?: PageTreeKey) =>
    useTenantSWR<{ pages: Array<{ id: string; title: string; projectId: string | null }> }>(q.trim().length > 0 ? PAGE_PATHS.search(q.trim(), tree) : null);

/** The refusal a person reads: the server's sentence, or `fallback`. */
export function pageRefusal(err: unknown, fallback: string): string {
    return err instanceof ApiClientError && err.reason ? err.reason : fallback;
}

export interface PagePlacement {
    afterId?: string | null;
    beforeId?: string | null;
}

export function usePageWrites() {
    const apiUrl = useTenantApiUrl();
    const { mutate } = useSWRConfig();
    const triggerUndo = useToastWithUndo();
    const toast = useToast();
    const t = useTranslations('pages');
    const root = apiUrl(PAGE_PATHS.root);

    /** Every pages read again: a tree, a page, a Deleted list, a search. */
    const revalidate = useCallback(() => mutate((key) => typeof key === 'string' && key.startsWith(root)), [mutate, root]);

    const remove = useCallback(
        (page: Pick<PageData, 'id' | 'title'>, onGone?: () => void) => {
            triggerUndo({
                message: t('deletedToast', { title: page.title }),
                undoMessage: t('undo'),
                action: () => apiSend('DELETE', apiUrl(PAGE_PATHS.one(page.id))),
                onCommit: () => {
                    void revalidate();
                    onGone?.();
                },
                onError: (err) => {
                    void revalidate();
                    toast.error(pageRefusal(err, t('failed')));
                },
            });
        },
        [apiUrl, revalidate, toast, triggerUndo, t],
    );

    return useMemo(
        () => ({
            revalidate,
            create: async (input: { projectId: string | null; parentId?: string | null; title?: string; kind?: PageKind } & PagePlacement) => {
                const created = await apiSend<PageData>('POST', root, input);
                await revalidate();
                return created;
            },
            rename: async (page: Pick<PageData, 'id' | 'version'>, title: string) => {
                const saved = await apiSend<PageData>('PATCH', apiUrl(PAGE_PATHS.one(page.id)), { title }, { ifMatch: page.version });
                await revalidate();
                return saved;
            },
            move: async (page: Pick<PageData, 'id'>, input: { projectId: string | null; parentId: string | null } & PagePlacement) => {
                const moved = await apiSend<PageData>('POST', apiUrl(PAGE_PATHS.move(page.id)), input);
                await revalidate();
                return moved;
            },
            /** Move up or down among its siblings; a refusal is a toast. */
            reorder: async (page: Pick<PageData, 'id' | 'projectId' | 'parentId'>, place: PagePlacement) => {
                try {
                    await apiSend<PageData>('POST', apiUrl(PAGE_PATHS.move(page.id)), { projectId: page.projectId, parentId: page.parentId, ...place });
                } catch (err) {
                    toast.error(pageRefusal(err, t('failed')));
                }
                await revalidate();
            },
            restore: async (page: Pick<DeletedPageData, 'id'>) => {
                try {
                    await apiSend<PageData>('POST', apiUrl(PAGE_PATHS.restore(page.id)));
                    toast.success(t('restored'));
                } catch (err) {
                    toast.error(pageRefusal(err, t('failed')));
                }
                await revalidate();
            },
            remove,
        }),
        [apiUrl, remove, revalidate, root, toast, t],
    );
}
