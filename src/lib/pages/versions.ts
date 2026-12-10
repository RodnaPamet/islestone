/**
 * Client-safe shapes of page versions, the export and the print view
 * (sub-phase 4.1e; docs/pages.md, "Versions" and "Export and print"; ADR
 * 0015 §4; owner decisions 348 to 350 and 365). The routes answer these; the
 * versions page reads them. A version's content travels as the Markdown and
 * the sanitised HTML the server wrote from it, never as its JSON.
 *
 * Written fresh for Islestone.
 */
import type { SanitizedHtml } from '@/lib/security/sanitized-html';
import type { CanvasRecord } from '@/lib/canvas/schema';

import type { PageData } from './types';

/** A saved version's name (the CHECK `PageVersion_name`). */
export const PAGE_VERSION_NAME_MAX = 120;

/** How a version was made (ADR 0006: Page version). */
export type PageVersionOrigin = 'AUTOMATIC' | 'SAVED' | 'BEFORE_RESTORE';

export interface PageVersionData {
    id: string;
    number: number;
    origin: PageVersionOrigin;
    /** A saved version's name; null otherwise or when none was given. */
    name: string | null;
    createdAt: string;
    /** Who saved or restored; null for an automatic version. */
    createdByUserId: string | null;
    /** Who edited the content since the version before it. */
    contributorIds: string[];
}

export interface PageVersionsData {
    page: PageData;
    /** When the page's content was last stored ("Current"); null while never stored. */
    currentAt: string | null;
    versions: PageVersionData[];
    /** More versions exist than the list holds (it shows the newest). */
    truncated: boolean;
    /** The names of the people the list names, for a reader of work items (4.1c rule 8); empty otherwise. */
    people: Record<string, string>;
    /** A reader of work items (4.2d): a canvas version's item shapes read their cards; otherwise they read "No access". */
    readsWorkItems: boolean;
    /** Asked on the server: a person who edits the page, in a writable tree (a canvas's since 4.2d). */
    affordances: { save: boolean; restore: boolean };
}

/** A version's content, or the current content (`id` `current`), as the server wrote it. */
export interface PageVersionContentData {
    id: string;
    /** Null for the current content. */
    number: number | null;
    markdown: string;
    /** `sanitizeRichTextHtml`'s output (decision 492): `PageDocument` inserts it. */
    html: SanitizedHtml;
    /** A canvas's content (4.2d, decision 395): its validated records, sorted by id; absent for a text page. */
    canvas?: { records: CanvasRecord[] };
}

/** What a save or a restore answered. */
export interface PageVersionWriteData {
    version: { id: string; number: number } | null;
    /** A restore: the version recorded before it (null while the next store has not recorded it). */
    beforeRestoreVersion?: { id: string; number: number } | null;
}

/** The current content's id in the content route. */
export const CURRENT_VERSION_ID = 'current';
