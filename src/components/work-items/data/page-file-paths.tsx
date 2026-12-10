'use client';

/**
 * A page's file routes (sub-phase 4.4c): the provider a page's Attachments
 * section, its comments' files and its previews sit under. Apart from
 * `file-paths.tsx` so an item's pages do not carry it.
 *
 * Written fresh for Islestone.
 */
import { useMemo, type ReactNode } from 'react';

import { pageFileReadPath } from '@/lib/files/attachments';

import { FilePathsContext, type FilePaths } from './file-paths';

export function pageFilePaths(pageId: string): FilePaths {
    return {
        read: (id, as) => pageFileReadPath(pageId, id, as),
        base: (id) => `/pages/${encodeURIComponent(pageId)}/files/${encodeURIComponent(id)}`,
    };
}

/** A page's files: everything below reads, allows and re-checks through the page's routes. */
export function PageFilePathsProvider({ pageId, children }: { pageId: string; children: ReactNode }) {
    const paths = useMemo(() => pageFilePaths(pageId), [pageId]);
    return <FilePathsContext.Provider value={paths}>{children}</FilePathsContext.Provider>;
}
