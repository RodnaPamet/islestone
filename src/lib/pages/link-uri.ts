/**
 * Which link targets a page or a comment may hold (sub-phase 4.1b; moved
 * here from `./schema.ts` in 4.1d so the server's rich-text validator,
 * `sanitizeRichTextDocument`, reads it without loading Tiptap: 4.1b, rule
 * 18). `./schema.ts` re-exports both names, so the editor's link extension
 * and the collaboration server's projection read the same rule.
 *
 * Client-safe and pure. Written fresh for Islestone.
 */

/** The link schemes `sanitizeRichTextHtml` allows (`src/lib/security/sanitize.ts`). */
export const PAGE_LINK_SCHEMES = ['http', 'https', 'mailto', 'tel'] as const;

/** A link longer than this is refused. */
export const PAGE_LINK_MAX = 2_048;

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
    if (url.length === 0 || url.length > PAGE_LINK_MAX) return false;
    if (/[\u0000-\u001f\u007f\s]/.test(url)) return false;
    if (url.startsWith('/')) return !url.startsWith('//') && !url.startsWith('/\\');
    const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase();
    return scheme !== undefined && (PAGE_LINK_SCHEMES as readonly string[]).includes(scheme);
}
