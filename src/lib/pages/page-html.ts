/**
 * A page's content as HTML for the print view and a version's view
 * (sub-phase 4.1e; docs/porting/maps/4.1.md, "Export (decision 365; 4.1e)"
 * and "The three added blocks"; docs/pages.md, "Export and print"; owner
 * decisions 351 and 365; H4: "Collaborative content is sanitised on the
 * server before any export").
 *
 * The static renderer's HTML (`@tiptap/static-renderer`'s schema-free
 * html-string renderer, which loads no Tiptap module: 4.1b rule 18) from the
 * validated `contentJson`, every node mapped to a tag `sanitizeRichTextHtml`
 * already allows, then passed through it. The sanitiser is NOT widened (no
 * `details`, `summary`, `aside` or `class`):
 *
 *   - a toggle is drawn open, its summary a bold paragraph, then its content;
 *   - a callout is a `blockquote` led by its tone's label in bold;
 *   - a table of contents is nested lists of links to the heading ids
 *     (`h1` to `h6` may carry an `id`);
 *   - references are what the caller resolved under the reader's visibility
 *     (an item's key and a page's title as links, a person's name as text,
 *     "No access" otherwise), exactly as the Markdown export writes them.
 *
 * Server-only (the sanitiser). Written fresh for Islestone.
 */
import { escapeHTML, escapeHTMLAttribute, renderJSONContentToString, serializeChildrenToHTMLString } from '@tiptap/static-renderer/json/html-string';

import { sanitizeRichTextHtml } from '@/lib/security/sanitize';
import type { SanitizedHtml } from '@/lib/security/sanitized-html';
import { headingsOf, textOfNode, type PageJsonNode, type PageReferenceResolver, type PageTextLabels } from './markdown';
import { isAllowedPageUri } from './link-uri';

type Children = string | string[] | undefined;
type NodeRender = (props: { node: PageJsonNode; children?: Children }) => string;
type MarkRender = (props: { mark: { type?: string; attrs?: Record<string, unknown> }; children?: Children }) => string;

const REL = 'noopener noreferrer';
const ID = /^[A-Za-z0-9_-]{1,64}$/;

function kids(children: Children): string {
    return serializeChildrenToHTMLString(children);
}

function link(href: string, text: string): string {
    return `<a href="${escapeHTMLAttribute(href)}" rel="${REL}">${text}</a>`;
}

function span(n: unknown): string {
    const v = Number(n);
    return Number.isInteger(v) && v > 1 && v <= 100 ? String(v) : '';
}

function cell(tag: 'th' | 'td', node: PageJsonNode, children: Children): string {
    const colspan = span(node.attrs?.colspan);
    const rowspan = span(node.attrs?.rowspan);
    return `<${tag}${colspan ? ` colspan="${colspan}"` : ''}${rowspan ? ` rowspan="${rowspan}"` : ''}>${kids(children)}</${tag}>`;
}

/** Nested lists of links for the table of contents. */
function contentsHtml(doc: PageJsonNode): string {
    const entries = headingsOf(doc).filter((h) => h.text.length > 0);
    if (entries.length === 0) return '';
    // Levels counted from the page's shallowest heading, so a page of `h2`s is one list.
    const top = Math.min(...entries.map((e) => e.level));
    let html = '';
    let depth = 0;
    for (const e of entries) {
        const level = Math.max(1, e.level - top + 1);
        if (depth === 0) {
            html += '<ul>';
            depth = 1;
        }
        while (depth < level) {
            html += '<li><ul>';
            depth++;
        }
        while (depth > level) {
            html += '</ul></li>';
            depth--;
        }
        const text = escapeHTML(e.text);
        html += `<li>${e.id ? link(`#${e.id}`, text) : text}</li>`;
    }
    while (depth > 1) {
        html += '</ul></li>';
        depth--;
    }
    return `${html}</ul>`;
}

/**
 * A page's content as sanitised HTML; `title`, when given, leads as an `h1`.
 */
export function pageToHtml(doc: PageJsonNode, refs: PageReferenceResolver, labels: PageTextLabels, title?: string): SanitizedHtml {
    const reference = (node: PageJsonNode): string => {
        const id = typeof node.attrs?.id === 'string' ? node.attrs.id : null;
        if (node.type === 'personMention') return escapeHTML(`@${(id ? refs.person(id) : null) ?? labels.unknownPerson}`);
        if (node.type === 'pageLink') {
            const page = id ? refs.page(id) : null;
            return page && isAllowedPageUri(page.href) ? link(page.href, escapeHTML(page.title)) : escapeHTML(labels.noAccess);
        }
        const item = id ? refs.item(id) : null;
        return item && isAllowedPageUri(item.href) ? link(item.href, escapeHTML(item.key)) : escapeHTML(labels.noAccess);
    };
    const nodeMapping: Record<string, NodeRender> = {
        doc: ({ children }) => kids(children),
        text: ({ node }) => escapeHTML(node.text ?? ''),
        paragraph: ({ children }) => `<p>${kids(children)}</p>`,
        heading: ({ node, children }) => {
            const level = Math.min(Math.max(Number(node.attrs?.level) || 1, 1), 6);
            const id = node.attrs?.id ?? node.attrs?.['data-toc-id'];
            return `<h${level}${typeof id === 'string' && ID.test(id) ? ` id="${id}"` : ''}>${kids(children)}</h${level}>`;
        },
        bulletList: ({ children }) => `<ul>${kids(children)}</ul>`,
        orderedList: ({ children }) => `<ol>${kids(children)}</ol>`,
        listItem: ({ children }) => `<li>${kids(children)}</li>`,
        blockquote: ({ children }) => `<blockquote>${kids(children)}</blockquote>`,
        codeBlock: ({ node }) => `<pre><code>${escapeHTML(textOfNode(node))}</code></pre>`,
        horizontalRule: () => '<hr />',
        hardBreak: () => '<br />',
        table: ({ children }) => `<table><tbody>${kids(children)}</tbody></table>`,
        tableRow: ({ children }) => `<tr>${kids(children)}</tr>`,
        tableHeader: ({ node, children }) => cell('th', node, children),
        tableCell: ({ node, children }) => cell('td', node, children),
        details: ({ children }) => kids(children),
        detailsSummary: ({ children }) => {
            const text = kids(children);
            return text.length > 0 ? `<p><strong>${text}</strong></p>` : '';
        },
        detailsContent: ({ children }) => kids(children),
        callout: ({ node, children }) => {
            const tone = (['info', 'success', 'warning', 'danger'] as const).find((t) => t === node.attrs?.tone) ?? 'info';
            return `<blockquote><p><strong>${escapeHTML(labels.tones[tone])}</strong></p>${kids(children)}</blockquote>`;
        },
        tableOfContents: () => contentsHtml(doc),
        personMention: ({ node }) => reference(node),
        workItemMention: ({ node }) => reference(node),
        pageLink: ({ node }) => reference(node),
        workItemEmbed: ({ node }) => `<p>${reference(node)}</p>`,
    };
    const markMapping: Record<string, MarkRender> = {
        bold: ({ children }) => `<strong>${kids(children)}</strong>`,
        italic: ({ children }) => `<em>${kids(children)}</em>`,
        strike: ({ children }) => `<s>${kids(children)}</s>`,
        code: ({ children }) => `<code>${kids(children)}</code>`,
        link: ({ mark, children }) => {
            const href = mark.attrs?.href;
            return isAllowedPageUri(href) ? link((href as string).trim(), kids(children)) : kids(children);
        },
    };
    const render = renderJSONContentToString({
        nodeMapping: nodeMapping as never,
        markMapping: markMapping as never,
        // A node or mark the schema does not know (never in a validated projection): its content, as text.
        unhandledNode: (({ children }: { children?: Children }) => kids(children)) as never,
        unhandledMark: (({ children }: { children?: Children }) => kids(children)) as never,
    });
    const body = render({ content: doc as never }) as string;
    const head = title !== undefined ? `<h1>${escapeHTML(title)}</h1>` : '';
    return sanitizeRichTextHtml(`${head}${body}`);
}
