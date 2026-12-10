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
 *     table-of-contents extension gives them.
 *   - **References** (sub-phase 4.1c; decisions 353 and 354; ADR 0005
 *     §6.3): a person mention (`personMention`), a work-item chip
 *     (`workItemMention`), a work-item embed (`workItemEmbed`, a block) and a
 *     page link (`pageLink`), each storing an `id` and nothing else, so a
 *     chip always shows the current name, key, title or state, read under
 *     the reader's visibility (`GET /work-items/refs`, `GET /pages/refs`), and
 *     what a reader may not see reads "No access". A person mention is
 *     recorded as a `Mention` row only for the person whose client inserted it
 *     (the collaboration server's store path).
 *   - **Item text** (decisions 340, 356 and 368; used from 4.1d): the subset
 *     descriptions and comments take: no table, toggle, callout, table of
 *     contents, work-item chip, embed or page link; person mentions, yes.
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
import Image from '@tiptap/extension-image';
import Link from '@tiptap/extension-link';
import { TableKit } from '@tiptap/extension-table';
import { Details, DetailsContent, DetailsSummary } from '@tiptap/extension-details';
import { TableOfContents } from '@tiptap/extension-table-of-contents';

import { isAllowedPageUri } from './link-uri';
import { isRefId } from './ref-id';

/** The node set's revision. Bump with any change to the extensions below. */
export const PAGE_SCHEMA_REVISION = 3;

/** The Yjs fragment a page's content lives in (Collaboration's default). */
export const PAGE_FRAGMENT = 'default';

/** A callout's tone: a closed set (decision 351). An unknown tone reads as `info`. */
export const CALLOUT_TONES = ['info', 'success', 'warning', 'danger'] as const;
export type CalloutTone = (typeof CALLOUT_TONES)[number];

export function normaliseCalloutTone(raw: unknown): CalloutTone {
    return typeof raw === 'string' && (CALLOUT_TONES as readonly string[]).includes(raw) ? (raw as CalloutTone) : 'info';
}

export { PAGE_LINK_SCHEMES, isAllowedPageUri } from './link-uri';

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

export { REF_ID, isRefId } from './ref-id';

/** The reference nodes, by name: each stores `id` alone (ADR 0005 §6.3). */
export const REFERENCE_NODES = ['personMention', 'workItemMention', 'workItemEmbed', 'pageLink'] as const;
export type ReferenceNode = (typeof REFERENCE_NODES)[number];

export function isReferenceNode(name: string): name is ReferenceNode {
    return (REFERENCE_NODES as readonly string[]).includes(name);
}

/**
 * A reference node: an atom holding one `id` (a person, a work item or a
 * page), never a name, key or title. `data-*` names it in HTML; nothing in it
 * is text, so a projection's plain text holds none of it (never a person's
 * name in a search row, ADR 0008).
 */
function referenceNode(name: ReferenceNode, tag: 'span' | 'div', block: boolean) {
    const marker = `data-${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
    return Node.create({
        name,
        group: block ? 'block' : 'inline',
        inline: !block,
        atom: true,
        selectable: true,
        draggable: block,
        addAttributes() {
            return {
                id: {
                    default: null,
                    parseHTML: (el: HTMLElement) => {
                        const id = el.getAttribute('data-id');
                        return isRefId(id) ? id : null;
                    },
                    renderHTML: (attrs: { id?: unknown }) => (isRefId(attrs.id) ? { 'data-id': attrs.id } : {}),
                },
            };
        },
        parseHTML() {
            return [{ tag: `${tag}[${marker}]` }];
        },
        renderHTML({ HTMLAttributes }) {
            return [tag, mergeAttributes(HTMLAttributes, { [marker]: '' })];
        },
        renderText() {
            return '';
        },
    });
}

/** A person, by id (decision 354); `@` chooses one. */
export const PersonMention = referenceNode('personMention', 'span', false);
/** A work item as an inline chip, by id (decision 353). */
export const WorkItemMention = referenceNode('workItemMention', 'span', false);
/** A work item as a block, by id (decision 353). */
export const WorkItemEmbed = referenceNode('workItemEmbed', 'div', true);
/** Another page, by id: shown with its current title. */
export const PageLink = referenceNode('pageLink', 'span', false);

/**
 * An image in a page (4.4c, decision 457; ADR 0005 §6.7): a block atom that
 * names one EMBEDDED attachment of the same page by id and holds nothing
 * else. Tiptap's image node with its attributes replaced: no `src`, `alt` or
 * `title` is ever stored or parsed, so no URL and no `data:` URI can enter a
 * page through it. The browser draws the attachment's preview copy from the
 * page's own file route; the collaboration server drops a node whose id is
 * not an embedded attachment of the page when it builds the projections.
 * Nothing in it is text: the plain-text projection (and so search) holds none
 * of it.
 */
export const PageImage = Image.extend({
    name: 'image',
    group: 'block',
    inline: false,
    atom: true,
    draggable: true,
    selectable: true,
    addAttributes() {
        return {
            attachmentId: {
                default: null,
                parseHTML: (el: HTMLElement) => {
                    const id = el.getAttribute('data-attachment-id');
                    return isRefId(id) ? id : null;
                },
                renderHTML: (attrs: { attachmentId?: unknown }) => (isRefId(attrs.attachmentId) ? { 'data-attachment-id': attrs.attachmentId } : {}),
            },
        };
    },
    parseHTML() {
        // Only Islestone's own marker: a pasted `<img src>` from anywhere is not an image here.
        return [{ tag: 'figure[data-page-image]' }];
    },
    renderHTML({ HTMLAttributes }) {
        return ['figure', mergeAttributes(HTMLAttributes, { 'data-page-image': '' })];
    },
    renderText() {
        return '';
    },
    addCommands() {
        return {};
    },
    addInputRules() {
        return [];
    },
}).configure({ inline: false, allowBase64: false });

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
        PersonMention,
        WorkItemMention,
        WorkItemEmbed,
        PageLink,
        PageImage,
    ];
}

/** The item-text subset: descriptions and comments (decisions 340, 356 and 368; 4.1d and 4.1g). */
export function itemTextSchemaExtensions(): Extensions {
    return [...core(false), PersonMention];
}
