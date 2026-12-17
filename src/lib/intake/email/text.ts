/**
 * Turning a received email into a request's text (sub-phase 2.6c;
 * docs/porting/maps/2.6.md "Parsing"): HTML to plain text (block tags to
 * newlines, entities decoded, scripts and styles dropped), quoted history
 * stripped (`>`-quoted lines, and everything from an "On … wrote:" line, an
 * Outlook header block or a signature delimiter on), and the detection of
 * auto-replies and bounces, which are dropped and never answered. Heuristic
 * by nature; each rule has a fixture in tests/unit/intake/email-parsing.test.ts.
 * Pure; written fresh for Islestone.
 */

import sanitizeHtml from 'sanitize-html';

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', copy: '©' };

export function decodeEntities(s: string): string {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
        if (e[0] === '#') {
            const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
        }
        return NAMED[e.toLowerCase()] ?? all;
    });
}

/**
 * `html` with every `<blockquote …>…</blockquote>` (each to the first close
 * after it, unnested) replaced by a line break, in one pass. The pattern this
 * replaces (`/<blockquote\b[\s\S]*?<\/blockquote\s*>/gi`) scanned to the end of
 * the text from every opening tag that had no close after it: quadratic, half
 * a minute for a megabyte of unclosed quotes (found by Hardening H2f's
 * fuzzing). Same answers, linear time.
 */
function withoutQuoteBlocks(html: string): string {
    const open = /<blockquote\b/gi;
    const close = /<\/blockquote\s*>/gi;
    let out = '';
    let from = 0;
    for (;;) {
        open.lastIndex = from;
        const o = open.exec(html);
        if (!o) break;
        close.lastIndex = o.index + o[0].length;
        const c = close.exec(html);
        if (!c) break; // no close after this opening, so none after any later one either
        out += `${html.slice(from, o.index)}\n`;
        from = c.index + c[0].length;
    }
    return out + html.slice(from);
}

/**
 * `pattern` replaced in `html` only up to its last `>`: past it no tag can
 * close, and an opening tag with no `>` after it made `[^>]*` scan to the end
 * of the text from every `<li` or `<p` of a long run (quadratic; H2f). Before
 * the last `>`, every attempt that starts a tag finds its `>`, so the answer
 * is the same as on the whole text. The last `>` is found again for each
 * pattern, because a rewrite before it can remove one (`<li<i>` turned into a
 * line break, the run of `<p ` before it had no `>` left: found by the
 * nightly's fuzzing).
 */
function replaceBeforeLastGt(html: string, pattern: RegExp, replacement: string): string {
    const end = html.lastIndexOf('>') + 1;
    return html.slice(0, end).replace(pattern, replacement) + html.slice(end);
}

/** The block-structure rewrites, each linear (`replaceBeforeLastGt`). */
function blockBreaks(html: string): string {
    let out = replaceBeforeLastGt(html, /<br\s*\/?>/gi, '\n');
    out = replaceBeforeLastGt(out, /<li\b[^>]*>/gi, '\n- ');
    out = replaceBeforeLastGt(out, /<\/(p|div|tr|h[1-6]|table|ul|ol|section|article|header|footer)\s*>/gi, '\n');
    return replaceBeforeLastGt(out, /<(p|div|tr|h[1-6]|table|ul|ol)\b[^>]*>/gi, '\n');
}

/** A `<` that cannot open a tag: not followed by a letter, `/`, `!` or `?`. Text to an HTML parser. */
const NON_TAG_LT = /<(?![A-Za-z/!?])/g;

/**
 * The C1 control characters that no character reference can produce: the HTML
 * parser turns `&#128;` to `&#159;` into their Windows-1252 characters (`&#128;`
 * is `€`), and no named reference means one (issue #194). Each is a candidate
 * stand-in for a `<` that cannot open a tag: one character of plain text, where
 * `&lt;` is an entity the sanitiser decodes one by one.
 */
const LT_STAND_INS = Array.from('\u0080\u0082\u0083\u0084\u0085\u0086\u0087\u0088\u0089\u008a\u008b\u008c\u008e\u0091\u0092\u0093\u0094\u0095\u0096\u0097\u0098\u0099\u009a\u009b\u009c\u009e\u009f');

/**
 * An opening tag near which a `&lt;` may be kept as written rather than
 * decoded: the raw-text elements whose content is kept (`<xmp>`, `<noembed>`,
 * `<noframes>`, `<plaintext>`), `<iframe>` (whose text the sanitiser parses
 * again, and escapes as written past its depth), a CDATA section (raw text
 * inside SVG or MathML) and, to be safe, `<noscript>` (whose browser end can
 * leave the sanitiser reading a script's raw text). Each is a fixed word after
 * `<`, so the pattern cannot backtrack over a run.
 */
const UNDECODED_TEXT_OPENER = /<(?:xmp|noembed|noframes|plaintext|iframe|noscript|!\[cdata\[)/i;

/**
 * The character to write for each `<` that cannot open a tag, or null to write
 * `&lt;`. A stand-in is used only where it reads back exactly: the text holds
 * no opener of undecoded text (where `&lt;` would stay `&lt;`), and does not
 * hold the stand-in itself, which no character reference produces, so every
 * one in the sanitised text is one written here.
 */
function ltStandInFor(blocks: string): string | null {
    if (UNDECODED_TEXT_OPENER.test(blocks)) return null;
    return LT_STAND_INS.find((c) => !blocks.includes(c)) ?? null;
}

/**
 * HTML mail to plain text. Block structure becomes line breaks first; then
 * `sanitize-html` (the library the plain-text sanitiser is built on) removes
 * every tag and comment and drops the contents of script, style, head and
 * title, so no tag is removed by a regular expression here. Its output is
 * entity-encoded text, decoded last; the stored body is sanitised again
 * (`cleanText`). A quoted reply in HTML mail is a blockquote, or Gmail's
 * quote block, and is dropped first.
 */
export function htmlToText(html: string): string {
    // A `<` that cannot open a tag is text to an HTML parser. Written as `&lt;`
    // it reads the same and costs the sanitiser a fraction of the time on a
    // long run of them (H2f); written as a stand-in character that no reference
    // can produce, it costs a fraction of that again, and is turned back into
    // `<` after decoding (issue #194, decision 682). Both give the same text:
    // a property holds this function equal to the `&lt;` one.
    const broken = blockBreaks(withoutQuoteBlocks(html));
    const standIn = ltStandInFor(broken);
    const blocks = broken.replace(NON_TAG_LT, standIn ?? '&lt;');
    const stripped = sanitizeHtml(blocks, {
        allowedTags: [],
        allowedAttributes: {},
        nonTextTags: ['script', 'style', 'head', 'title', 'noscript', 'textarea', 'option'],
    });
    const decoded = decodeEntities(stripped);
    return (standIn === null ? decoded : decoded.replaceAll(standIn, '<'))
        .split('\n')
        .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

const CUT_AT = [
    /^On .{1,300}wrote:\s*$/i,
    /^-{2,}\s*Original Message\s*-{2,}/i,
    /^-{2,}\s*Forwarded message\s*-{2,}/i,
    /^Le .{1,300} a écrit\s*:\s*$/i,
    /^Am .{1,300} schrieb .{1,200}:\s*$/i,
    /^_{10,}\s*$/,
];

/** The text without quoted history and signature. */
export function stripQuotedHistory(text: string): string {
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const kept: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const t = line.trim();
        if (CUT_AT.some((re) => re.test(t))) break;
        // "On Mon, 3 Feb 2026 at 10:00, Ada Lovelace <ada@example.com>" wrapped onto two lines.
        if (/^On .{1,200}$/i.test(t) && /wrote:\s*$/i.test((lines[i + 1] ?? '').trim()) && !/wrote:/i.test(t)) break;
        // An Outlook header block: From: … then Sent:/Date: … within a few lines.
        if (/^From:\s.+/i.test(t) && lines.slice(i + 1, i + 5).some((l) => /^(Sent|Date):\s/i.test(l.trim()))) break;
        // The signature delimiter (RFC 3676): "-- " alone.
        if (line === '-- ' || t === '--') break;
        if (t.startsWith('>')) continue;
        kept.push(line.trimEnd());
    }
    return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export interface AutoReplyHeaders {
    get(name: string): string | null;
}

/** Whether a message is an auto-reply, a bounce or bulk mail: dropped, and never answered (no mail loops). */
export function isAutomatedMessage(h: AutoReplyHeaders, contentType: string, fromAddress: string | null): boolean {
    const autoSubmitted = h.get('auto-submitted');
    if (autoSubmitted && autoSubmitted.trim().toLowerCase() !== 'no') return true;
    const precedence = (h.get('precedence') ?? '').trim().toLowerCase();
    if (['bulk', 'junk', 'list', 'auto_reply'].includes(precedence)) return true;
    if (h.get('x-autoreply') !== null || h.get('x-autorespond') !== null) return true;
    if ((h.get('return-path') ?? '').replace(/\s/g, '') === '<>') return true;
    if (contentType === 'multipart/report') return true;
    if (fromAddress && /^(mailer-daemon|postmaster)@/i.test(fromAddress)) return true;
    return false;
}
