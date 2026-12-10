'use client';

/**
 * Where a file's routes are (sub-phase 4.4c): an item's or an item
 * comment's file is read, allowed and checked again under `/files/<id>`
 * (`work_items.view`); a page's or a page comment's under
 * `/pages/<pageId>/files/<id>` (`pages.view`), so each route carries its
 * parent's key literally. The attachment list and its preview read the
 * paths from here; a page's panel provides its own.
 *
 * Written fresh for Islestone.
 */
import { createContext, useContext } from 'react';

import { fileReadPath, type FileReadAs } from '@/lib/files/attachments';

export interface FilePaths {
    /** The read route's path (`?as=`), relative to the workspace's API. */
    read: (attachmentId: string, as: FileReadAs) => string;
    /** The file's own path, under which `allow` and `recheck` sit. */
    base: (attachmentId: string) => string;
}

export const ITEM_FILE_PATHS: FilePaths = {
    read: fileReadPath,
    base: (id) => `/files/${encodeURIComponent(id)}`,
};

export const FilePathsContext = createContext<FilePaths>(ITEM_FILE_PATHS);

export function useFilePaths(): FilePaths {
    return useContext(FilePathsContext);
}
