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
import { useCallback, useEffect, useMemo } from 'react';
import { useSWRConfig } from 'swr';

import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import { ApiClientError, apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { PAGE_REFS_MAX, type DeletedPageData, type PageChildren, type PageData, type PageDetail, type PageKind, type PageMentionsData, type PageRefData, type PageTreeKey, type PageWatchData } from '@/lib/pages/types';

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
    /** 4.1c: page links' chips, and watching a page. */
    refs: (ids: readonly string[]) => `/pages/refs?ids=${ids.map(encodeURIComponent).join(',')}`,
    watch: (id: string) => `/pages/${encodeURIComponent(id)}/watch`,
    mentions: (id: string) => `/pages/${encodeURIComponent(id)}/mentions`,
} as const;

/**
 * The people a page's body has recorded (4.1c, decision 354): a person chip
 * is drawn only for them. A store follows an edit by two to ten seconds, so a
 * mention just typed is read again after each (`expect`): it becomes a chip
 * once the server has recorded it, and stays plain text when it never does.
 */
export function usePageMentions(pageId: string | null, named: readonly string[]): Set<string> {
    const { data, mutate } = useTenantSWR<PageMentionsData>(pageId ? PAGE_PATHS.mentions(pageId) : null, { keepPreviousData: true });
    const recorded = useMemo(() => new Set(data?.mentions ?? []), [data]);
    const pending = named.some((id) => !recorded.has(id));
    const namedKey = named.join(',');
    useEffect(() => {
        if (!pageId || !pending) return undefined;
        const timers = [3_000, 11_000].map((ms) => setTimeout(() => void mutate(), ms));
        return () => timers.forEach(clearTimeout);
        // A new set of named people schedules the re-reads again.
    }, [mutate, namedKey, pageId, pending]);
    return recorded;
}

/** Page links' chips (4.1c): each id's current title, or `access: 'none'`; the first 100 ids a page names. */
export function usePageRefs(ids: readonly string[]): Map<string, PageRefData> {
    const sorted = useMemo(() => [...new Set(ids)].sort().slice(0, PAGE_REFS_MAX), [ids]);
    const { data } = useTenantSWR<{ refs: PageRefData[] }>(sorted.length > 0 ? PAGE_PATHS.refs(sorted) : null, { keepPreviousData: true });
    return useMemo(() => new Map((data?.refs ?? []).map((r) => [r.id, r])), [data]);
}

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

export const usePageChildren = (tree: PageTreeKey, parentId: string | null, opts: { fallback?: PageChildren; after?: string | null } = {}) =>
    useTenantSWR<PageChildren>(PAGE_PATHS.children(tree, parentId, opts.after), opts.fallback ? { fallbackData: opts.fallback } : {});

export const usePage = (id: string, fallback?: PageDetail) => useTenantSWR<PageDetail>(PAGE_PATHS.one(id), fallback ? { fallbackData: fallback } : {});

export const useDeletedPages = (tree: PageTreeKey, enabled: boolean) =>
    useTenantSWR<{ pages: DeletedPageData[] }>(enabled ? PAGE_PATHS.deleted(tree) : null);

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
