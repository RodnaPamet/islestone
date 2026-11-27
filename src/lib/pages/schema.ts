/**
 * The page editor's schema, shared by the browser and the collaboration
 * server (sub-phase 4.1b; docs/porting/maps/4.1.md, "One schema, browser and
 * server"; ADR 0015 §2 and §5; owner decisions 345 and 351).
 *
 * One list of Tiptap extensions defines every node, mark and attribute a page
 * may hold. The editor (`src/components/pages/editor/`) adds only what draws
 * or binds (node views, Collaboration, carets, the placeholder, the slash
 * menu); the collaboration server builds its ProseMirror schema from the same
 * list (`getSchema`), so a node the browser can write is a node the server can
 * project, and nothing else is.
 *
 *   - **Page blocks** (decision 351, option B): paragraphs, headings 1 to 3,
 *     bullet and numbered lists, quote, a plain code block, divider, table,
 *     hard break; the marks bold, italic, strike, inline code and link;
 *     toggles (Tiptap's `details`, `detailsSummary`, `detailsContent`, open
 *     state never stored: `persist: false`), callouts (Islestone's own
 *     `callout` node with a closed `tone`) and a table of contents
 *     (Islestone's `tableOfContents` node, computed when shown, never stored
 *     as text). Headings carry the `id` / `data-toc-id` attributes the
 *     table-of-contents extension gives them. Mentions, embeds and page links
 *     join in 4.1c with a revision bump.
 *   - **Item text** (decisions 340 and 356; used from 4.1d): the subset
 *     descriptions and comments take: no table, toggle, callout or table of
 *     contents. Person mentions join it in 4.1c.
 *   - **Links** keep only the sanitiser's schemes (`http`, `https`, `mailto`,
 *     `tel`) and same-origin paths (`isAllowedPageUri`): the link extension
 *     calls it when it renders, parses and pastes, so a link another client
 *     wrote with another scheme is neither rendered nor followed, and the
 *     server's projection drops the mark (`src/lib/pages/projection.ts`).
 *
 * `PAGE_SCHEMA_REVISION` changes with any change to the node set; the
 * projections record the revision they were built with
 * (`PageContent.schemaRevision`).
 *
 * Client-safe: no React of its own, no server import. Tiptap's API is reached
 * through `@tiptap/react`, never a direct `@tiptap/core` (ADR 0001 D3's note
 * for 4.1: the Tiptap 2 that tldraw brings in 4.2 must never be the one an
 * import of `@tiptap/core` resolves to). Written fresh for Islestone.
 */
import { Node, mergeAttributes, type Extensions } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import { TableKit } from '@tiptap/extension-table';
import { Details, DetailsContent, DetailsSummary } from '@tiptap/extension-details';
import { TableOfContents } from '@tiptap/extension-table-of-contents';

/** The node set's revision. Bump with any change to the extensions below. */
export const PAGE_SCHEMA_REVISION = 1;

/** The Yjs fragment a page's content lives in (Collaboration's default). */
export const PAGE_FRAGMENT = 'default';

/** A callout's tone: a closed set (decision 351). An unknown tone reads as `info`. */
export const CALLOUT_TONES = ['info', 'success', 'warning', 'danger'] as const;
export type CalloutTone = (typeof CALLOUT_TONES)[number];

export function normaliseCalloutTone(raw: unknown): CalloutTone {
    return typeof raw === 'string' && (CALLOUT_TONES as readonly string[]).includes(raw) ? (raw as CalloutTone) : 'info';
}

/** The link schemes `sanitizeRichTextHtml` allows (`src/lib/security/sanitize.ts`). */
export const PAGE_LINK_SCHEMES = ['http', 'https', 'mailto', 'tel'] as const;
const LINK_MAX = 2_048;

/**
 * Whether a link's target may stand: an absolute `http`, `https`, `mailto`
 * or `tel` URL, or a same-origin path (`/…`, never `//…`). Anything else,
 * `javascript:` and `data:` included, is refused. Control characters and
 * whitespace inside the scheme are refused rather than stripped, so no
 * browser can read a scheme this check did not see.
 */
export function isAllowedPageUri(raw: unknown): boolean {
    if (typeof raw !== 'string') return false;
    const url = raw.trim();
    if (url.length === 0 || url.length > LINK_MAX) return false;
     
    if (/[\u0000-\u001f\u007f\s]/.test(url)) return false;
    if (url.startsWith('/')) return !url.startsWith('//') && !url.startsWith('/\\');
    const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase();
    return scheme !== undefined && (PAGE_LINK_SCHEMES as readonly string[]).includes(scheme);
}

/** A heading's anchor id, as the table of contents writes it: a uuid-like token. */
export const HEADING_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Islestone's callout: block content under a tone (decision 351). */
export const Callout = Node.create({
    name: 'callout',
    group: 'block',
    content: 'block+',
    defining: true,
    addAttributes() {
        return {
            tone: {
                default: 'info',
                parseHTML: (el: HTMLElement) => normaliseCalloutTone(el.getAttribute('data-tone')),
                renderHTML: (attrs: { tone?: unknown }) => ({ 'data-tone': normaliseCalloutTone(attrs.tone) }),
            },
        };
    },
    parseHTML() {
        return [{ tag: 'div[data-callout]' }];
    },
    renderHTML({ HTMLAttributes }) {
        return ['div', mergeAttributes(HTMLAttributes, { 'data-callout': '' }), 0];
    },
});

/**
 * Islestone's table of contents: a block with no content of its own. Its
 * list is computed from the page's headings each time it is drawn (the
 * editor's node view) or exported (4.1e), never stored as text.
 */
export const TableOfContentsBlock = Node.create({
    name: 'tableOfContents',
    group: 'block',
    atom: true,
    selectable: true,
    draggable: false,
    parseHTML() {
        return [{ tag: 'div[data-table-of-contents]' }];
    },
    renderHTML({ HTMLAttributes }) {
        return ['div', mergeAttributes(HTMLAttributes, { 'data-table-of-contents': '' })];
    },
});

/**
 * The table-of-contents extension, which gives headings their anchor ids and
 * keeps the list of headings the `tableOfContents` node draws. Renamed so its
 * extension name does not collide with the node's (the stored name is the
 * node's; an extension's name is never stored). Its storage is
 * `editor.storage.headingAnchors`.
 */
export const HeadingAnchors = TableOfContents.extend({ name: 'headingAnchors' });

/** The hardened link mark: our schemes, no automatic opening, safe `rel`. */
function pageLink() {
    return Link.configure({
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: null },
        isAllowedUri: (url) => isAllowedPageUri(url),
        shouldAutoLink: (url) => isAllowedPageUri(url),
    });
}

/** The core blocks both node sets share. The editor binds history to Yjs, so Tiptap's own undo is off. */
function core(withTables: boolean): Extensions {
    return [
        StarterKit.configure({
            heading: { levels: [1, 2, 3] },
            link: false,
            underline: false,
            undoRedo: false,
            trailingNode: false,
        }),
        pageLink(),
        ...(withTables ? [TableKit.configure({ table: { resizable: false } })] : []),
    ];
}

/** Every node, mark and attribute a page may hold (decision 351). */
export function pageSchemaExtensions(): Extensions {
    return [
        ...core(true),
        Details.configure({ persist: false }),
        DetailsSummary,
        DetailsContent,
        HeadingAnchors.configure({ anchorTypes: ['heading'] }),
        TableOfContentsBlock,
        Callout,
    ];
}

/** The item-text subset: descriptions and comments (decisions 340, 356; 4.1d and 4.1g). */
export function itemTextSchemaExtensions(): Extensions {
    return core(false);
}
