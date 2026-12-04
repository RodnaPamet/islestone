/**
 * `Content-Disposition` filenames — one sanitiser, one header builder
 * (sub-phase 4.4a; ADR 0017 "Downloads"; docs/files.md).
 *
 * Copied from inflect-compliance `src/lib/http/content-disposition.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and adapted
 * (PROVENANCE.md): the header also carries RFC 6266's `filename*=UTF-8''…`
 * when the name has non-ASCII letters, so a Bulgarian name reaches the
 * Downloads folder whole, while `filename` keeps inflect's ASCII fallback.
 *
 * ## The bug this closes (inflect's)
 *
 * A filename interpolated into a quoted string, `attachment; filename="…"`,
 * with three characters that matter:
 *
 *   - `"`  closes the quoted-string early, letting the rest of the value be
 *          read as further header PARAMETERS;
 *   - CR / LF  terminate the header line entirely (response splitting).
 *
 * Partial sanitisation (removing whitespace but not quotes) reads as
 * sanitisation in review; this one helper is where every caller goes.
 */

/** Fallback when a name sanitises down to nothing. */
const FALLBACK = 'download';

/**
 * Make a filename safe to interpolate into a quoted `Content-Disposition`
 * parameter: every character outside printable ASCII becomes `_` (the CR/LF
 * defence), the double quote becomes `'`, and leading or trailing spaces and
 * dots are trimmed. Both of the first two steps are load-bearing.
 */
export function sanitizeContentDispositionFilename(name: string | null | undefined): string {
    const cleaned = (name ?? '')
        .replace(/[^\x20-\x7E]/g, '_')
        .replace(/"/g, "'")
        .replace(/^[\s.]+|[\s.]+$/g, '');
    return cleaned || FALLBACK;
}

/**
 * RFC 5987's `ext-value` for a name with non-ASCII letters, or `null` when
 * the ASCII `filename` already says it. Control characters are dropped first;
 * everything outside `attr-char` is percent-encoded, so no quote, semicolon,
 * CR or LF survives.
 */
function extendedFilename(name: string | null | undefined): string | null {
    const raw = (name ?? '').normalize('NFC').replace(/[\x00-\x1F\x7F-\x9F]/g, '').replace(/^[\s.]+|[\s.]+$/g, '');
    if (!/[^\x00-\x7F]/.test(raw)) return null;
    const encoded = Array.from(new TextEncoder().encode(raw))
        .map((byte) => {
            const c = String.fromCharCode(byte);
            return /[A-Za-z0-9!#$&+.^_`|~-]/.test(c) ? c : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
        })
        .join('');
    return `UTF-8''${encoded}`;
}

/**
 * Build the whole header value. Prefer this over hand-interpolating, so the
 * quoting and the sanitising cannot drift apart at a call site.
 *
 * @param disposition `attachment` (default) forces a download; `inline` lets
 *   the browser render it. Never derive this from user input — an `inline`
 *   HTML file is stored XSS on our origin.
 */
export function contentDispositionHeader(
    name: string | null | undefined,
    disposition: 'attachment' | 'inline' = 'attachment',
): string {
    const base = `${disposition}; filename="${sanitizeContentDispositionFilename(name)}"`;
    const extended = extendedFilename(name);
    return extended ? `${base}; filename*=${extended}` : base;
}
