'use client';

/**
 * A page's versions in the browser (sub-phase 4.1e; docs/pages.md,
 * "Versions"): the list and a version's content, read through
 * `use-tenant-swr.ts` at the routes' own paths; "Save version" through
 * `apiSend`; a restore through the undo toast, sent when the window closes
 * (`tests/guards/undo-toast-coverage.test.ts`: it replaces the page's
 * content for everyone editing it, so a mistaken click is taken back before
 * anything is recorded). After a write every versions read of the page and
 * the page itself are read again.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useMemo } from 'react';
import { useSWRConfig } from 'swr';

import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import { apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import type { PageVersionContentData, PageVersionData, PageVersionsData, PageVersionWriteData } from '@/lib/pages/versions';

import { pageRefusal } from '../use-pages';

export const PAGE_VERSION_PATHS = {
    list: (pageId: string) => `/pages/${encodeURIComponent(pageId)}/versions`,
    one: (pageId: string, versionId: string) => `/pages/${encodeURIComponent(pageId)}/versions/${encodeURIComponent(versionId)}`,
    restore: (pageId: string, versionId: string) => `/pages/${encodeURIComponent(pageId)}/versions/${encodeURIComponent(versionId)}/restore`,
} as const;

export const usePageVersions = (pageId: string, fallback?: PageVersionsData) =>
    useTenantSWR<PageVersionsData>(PAGE_VERSION_PATHS.list(pageId), fallback ? { fallbackData: fallback } : {});

/** A version's content (`current`: the page's stored content); `null` reads nothing. */
export const usePageVersionContent = (pageId: string, versionId: string | null) =>
    useTenantSWR<PageVersionContentData>(versionId ? PAGE_VERSION_PATHS.one(pageId, versionId) : null);

export function usePageVersionWrites(pageId: string) {
    const apiUrl = useTenantApiUrl();
    const { mutate } = useSWRConfig();
    const triggerUndo = useToastWithUndo();
    const toast = useToast();
    const t = useTranslations('pages.versions');
    const pageUrl = apiUrl(`/pages/${encodeURIComponent(pageId)}`);

    /** The page, its versions and every version's content, read again. */
    const revalidate = useCallback(() => mutate((key) => typeof key === 'string' && (key === pageUrl || key.startsWith(`${pageUrl}/versions`))), [mutate, pageUrl]);

    const save = useCallback(
        async (name: string | null): Promise<PageVersionWriteData> => {
            const saved = await apiSend<PageVersionWriteData>('POST', apiUrl(PAGE_VERSION_PATHS.list(pageId)), { name });
            await revalidate();
            return saved;
        },
        [apiUrl, pageId, revalidate],
    );

    const restore = useCallback(
        (version: Pick<PageVersionData, 'id' | 'number'>, onDone?: () => void) => {
            triggerUndo({
                message: t('restoringToast', { number: version.number }),
                undoMessage: t('undo'),
                action: () => apiSend<PageVersionWriteData>('POST', apiUrl(PAGE_VERSION_PATHS.restore(pageId, version.id))),
                onCommit: (answer: PageVersionWriteData) => {
                    void revalidate();
                    toast.success(
                        answer.beforeRestoreVersion
                            ? t('restoredWithBefore', { number: version.number, before: answer.beforeRestoreVersion.number })
                            : t('restored', { number: version.number }),
                    );
                    onDone?.();
                },
                onError: (err) => {
                    void revalidate();
                    toast.error(pageRefusal(err, t('restoreFailed')));
                },
            });
        },
        [apiUrl, pageId, revalidate, t, toast, triggerUndo],
    );

    return useMemo(() => ({ save, restore, revalidate }), [save, restore, revalidate]);
}
