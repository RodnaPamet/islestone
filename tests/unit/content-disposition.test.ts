/**
 * `Content-Disposition` filename injection (sub-phase 4.4a).
 *
 * Copied from inflect-compliance `tests/unit/content-disposition.test.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and adapted
 * (PROVENANCE.md): the cases below the line are Islestone's, for the
 * `filename*=UTF-8''…` parameter it adds for non-ASCII names.
 *
 * Two character classes matter: `"` closes the quoted-string early, and
 * CR / LF terminate the header line (response splitting). These assert the
 * sanitiser's OUTPUT, not that it was called.
 */
import {
    sanitizeContentDispositionFilename as clean,
    contentDispositionHeader as header,
} from '@/lib/http/content-disposition';

describe('sanitizeContentDispositionFilename', () => {
    it('neutralises the quote that would end the quoted-string', () => {
        // The payload: close the filename, then append a parameter.
        const out = clean('report".pdf; filename="evil');
        expect(out).not.toContain('"');
        // And the value survives in readable form — we neutralise, not strip.
        expect(out).toContain('report');
    });

    it.each([
        ['CR', 'a\rb'],
        ['LF', 'a\nb'],
        ['CRLF', 'a\r\nb'],
        ['NUL', 'a\0b'],
        ['vertical tab', 'a\x0bb'],
    ])('removes %s, so the header line cannot be terminated', (_label, input) => {
        const out = clean(input);
        expect(out).not.toMatch(/[\r\n\x00-\x1f]/);
    });

    it('defeats a full response-splitting payload', () => {
        const out = header('x\r\nSet-Cookie: admin=1');
        // The property that matters is that the header is ONE LINE. The
        // literal text `Set-Cookie: admin=1` does survive, inside the quoted
        // filename — and that is fine, because without a newline it is a
        // filename, not a header. Asserting its absence would be testing the
        // wrong thing (and would fail on a correct implementation).
        expect(out).not.toMatch(/[\r\n]/);
        expect(out).toBe(`attachment; filename="x__Set-Cookie: admin=1"`);
    });

    it('leaves an ordinary filename alone', () => {
        expect(clean('Q3 access review.pdf')).toBe('Q3 access review.pdf');
        expect(clean('ISO27001_SoA_2026-08-15.csv')).toBe('ISO27001_SoA_2026-08-15.csv');
    });

    it.each([
        ['empty', ''],
        ['null', null],
        ['undefined', undefined],
        ['only dots and spaces', '  ... '],
    ])('falls back rather than emitting an empty filename for %s', (_l, input) => {
        // `filename=""` is not useful to a browser and reads as a bug.
        expect(clean(input as string | null | undefined)).toBe('download');
    });

    it('maps a control-character-only name to placeholders, not empty', () => {
        // Safe either way; recorded so the behaviour is deliberate rather
        // than discovered. It does not hit the `download` fallback because
        // the underscores are real characters.
        expect(clean('\r\n\0')).toBe('___');
    });

    it('trims leading/trailing dots and spaces', () => {
        // These round-trip badly through Windows and some proxies.
        expect(clean('  report.pdf  ')).toBe('report.pdf');
        expect(clean('...report.pdf')).toBe('report.pdf');
    });
});

describe('contentDispositionHeader', () => {
    it('builds a well-formed attachment header', () => {
        expect(header('report.pdf')).toBe('attachment; filename="report.pdf"');
    });

    it('supports inline without letting it be derived from input', () => {
        // The parameter is a literal at every call site by design: an
        // `inline` HTML file is stored XSS on our own origin.
        expect(header('preview.png', 'inline')).toBe('inline; filename="preview.png"');
    });

    it('sanitises through the builder, not only the bare helper', () => {
        // A caller reaching for the builder must not get a weaker guarantee
        // than one reaching for the sanitiser.
        expect(header('a".pdf')).toBe(`attachment; filename="a'.pdf"`);
    });

    /**
     * The real payload, end to end: an audit-pack name a tenant user typed.
     * `packs.ts` built its filename from exactly this field.
     */
    it('is safe for a tenant-authored audit-pack name', () => {
        const packName = 'Q3"; filename="owned.html'; // pragma: allowlist secret
        const out = header(`${packName.replace(/\s+/g, '-')}-audit-pack.csv`);

        // The text `filename=` appears twice — once as the real parameter and
        // once INSIDE the quoted value. That is expected and harmless; the
        // security property is that the value cannot CLOSE its own quotes, so
        // the second one can never be parsed as a parameter.
        //
        // Exactly two quotes in the whole header: the pair that delimits the
        // filename. Any third would mean the value escaped.
        expect((out.match(/"/g) ?? []).length).toBe(2);
        expect(out.startsWith('attachment; filename="')).toBe(true);
        expect(out.endsWith('"')).toBe(true);
    });
});

describe('contentDispositionHeader — non-ASCII names (Islestone)', () => {
    it('adds filename* for a Bulgarian name and keeps the ASCII fallback', () => {
        const out = header('Отчет за март.pdf');
        expect(out).toBe(`attachment; filename="_____ __ ____.pdf"; filename*=UTF-8''%D0%9E%D1%82%D1%87%D0%B5%D1%82%20%D0%B7%D0%B0%20%D0%BC%D0%B0%D1%80%D1%82.pdf`);
        expect(decodeURIComponent(out.split("UTF-8''")[1]!)).toBe('Отчет за март.pdf');
    });

    it('never lets a quote, a semicolon or a line break into filename*', () => {
        const out = header('я";\r\nSet-Cookie: x=1.pdf');
        expect(out).not.toMatch(/[\r\n]/);
        const ext = out.split('filename*=')[1]!;
        expect(ext).not.toMatch(/[";\s]/);
        expect((out.match(/"/g) ?? []).length).toBe(2);
    });

    it('adds nothing for an ASCII name', () => {
        expect(header('report.pdf')).not.toContain('filename*');
    });
});
