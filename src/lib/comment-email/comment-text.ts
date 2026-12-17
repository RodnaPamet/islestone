/**
 * A work-item comment as an email carries it (sub-phase 5.4d, owner decision
 * 714, amending decision 130 for the `WORK_ITEM_COMMENTED` and
 * `WORK_ITEM_MENTIONED` emails): the comment's item-text document as HTML,
 * through 4.1e's static renderer (`pageToHtml`, whose output is
 * `sanitizeRichTextHtml`'s), and as plain text, each block a paragraph, a
 * person mention its name.
 *
 * A mention names the person as text whatever the stored rows say (an email
 * draws no chip); a person who is not a member of the workspace reads as
 * "someone". The text is cut at `COMMENT_EMAIL_TEXT_MAX` characters, so an
 * email never carries more than a comment holds.
 *
 * Server-only (the sanitiser). Written fresh for Islestone.
 */
import type { PageJsonNode } from '@/lib/pages/markdown';
import { pageToHtml } from '@/lib/pages/page-html';
import type { ItemTextDocument, ItemTextNode } from '@/lib/pages/item-text';
import type { SanitizedHtml } from '@/lib/security/sanitized-html';

/** The most of a comment's text an email carries (a comment's own bound). */
export const COMMENT_EMAIL_TEXT_MAX = 10_000;

export const UNKNOWN_PERSON = 'someone';

export interface CommentEmailText {
    html: SanitizedHtml;
    text: string;
}

const TEXTBLOCKS: ReadonlySet<string> = new Set(['paragraph', 'heading', 'codeBlock']);

function inline(node: ItemTextNode, nameOf: (id: string) => string | null): string {
    let out = '';
    for (const child of node.content ?? []) {
        if (child.type === 'text') out += child.text ?? '';
        else if (child.type === 'hardBreak') out += '\n';
        else if (child.type === 'personMention' && typeof child.attrs?.id === 'string') out += `@${nameOf(child.attrs.id) ?? UNKNOWN_PERSON}`;
    }
    return out;
}

function blocks(node: ItemTextNode, nameOf: (id: string) => string | null, out: string[], prefix: string): void {
    if (TEXTBLOCKS.has(node.type)) {
        out.push(prefix + inline(node, nameOf));
        return;
    }
    if (node.type === 'listItem') {
        const [first, ...rest] = node.content ?? [];
        if (first) blocks(first, nameOf, out, `${prefix}- `);
        for (const child of rest) blocks(child, nameOf, out, `${prefix}  `);
        return;
    }
    if (node.type === 'blockquote') {
        for (const child of node.content ?? []) blocks(child, nameOf, out, `${prefix}> `);
        return;
    }
    for (const child of node.content ?? []) blocks(child, nameOf, out, prefix);
}

/** The comment's plain text for an email's text part: blocks a blank line apart. */
export function commentPlainText(doc: ItemTextDocument, nameOf: (id: string) => string | null): string {
    const out: string[] = [];
    for (const node of doc.content) blocks(node, nameOf, out, '');
    const text = out.join('\n\n').trim();
    return text.length > COMMENT_EMAIL_TEXT_MAX ? `${text.slice(0, COMMENT_EMAIL_TEXT_MAX)}…` : text;
}

/** The comment for an email: sanitised HTML and plain text. */
export function commentEmailText(doc: ItemTextDocument, nameOf: (id: string) => string | null): CommentEmailText {
    const html = pageToHtml(
        doc as unknown as PageJsonNode,
        { item: () => null, page: () => null, person: (id) => nameOf(id) },
        { tones: { info: 'Note', success: 'Success', warning: 'Warning', danger: 'Danger' }, noAccess: 'No access', unknownPerson: UNKNOWN_PERSON },
    );
    return { html, text: commentPlainText(doc, nameOf) };
}
