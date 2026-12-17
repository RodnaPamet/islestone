/**
 * Property fuzzing of the inbound email parsers (Hardening H2f;
 * docs/porting/maps/H2.md part 6): `mime.ts`, `rfc2047.ts`, `text.ts` and
 * `content.ts` under `src/lib/intake/email/`, over messages mutated from the
 * seed corpus (`email-corpus.ts`).
 *
 * For any message mutated from the corpus, up to `FUZZ_MESSAGE_MAX_BYTES`:
 *   - parsing never throws;
 *   - it finishes in under 50 ms (a pattern that backtracks shows as a
 *     timeout, not as a slow night);
 *   - the output is bounded: a title of 1 to 200 characters with no control
 *     character, a body of at most 10,000, an address with no whitespace,
 *     an attachment count no larger than the message's lines;
 *   - no markup re-forms in what is stored (`<scr<script>ipt>`): the title and
 *     body as the usecase sanitises them hold no element when read as HTML.
 * And at the raw message's own cap, 10 MB (`RAW_EMAIL_MAX_BYTES`), every
 * hostile shape finishes within two seconds: linear time, where a quadratic
 * step takes minutes.
 */
import fc from 'fast-check';
import sanitizeHtml from 'sanitize-html';

import { contentFromRaw, MAX_BODY, MAX_HEADER_SCAN, MAX_HTML_SCAN, MAX_TEXT_SCAN, MAX_TITLE } from '@/lib/intake/email/content';
import { attachmentName, decodeAttachmentPart, displayHeader, headerParams, MAX_DEPTH, MAX_NAME_LENGTH, MAX_NAME_PARAM_SCAN, MAX_PARTS, parseEmail, splitMultipart } from '@/lib/intake/email/mime';
import { RAW_EMAIL_MAX_BYTES } from '@/lib/intake/email/resend-download';
import { decodeEncodedWords } from '@/lib/intake/email/rfc2047';
import { decodeEntities, htmlToText, stripQuotedHistory } from '@/lib/intake/email/text';
import { sanitizePlainText } from '@/lib/security/sanitize';

import { assertFuzz, bestTimeMs, fuzzTimeout } from '../../../helpers/fuzz';

import { loadCorpus } from './email-corpus';

/** The largest message a mutation makes. */
const FUZZ_MESSAGE_MAX_BYTES = 256 * 1024;
const PER_MESSAGE_MS = 50;
const AT_CAP_MS = 2_000;

const corpus = loadCorpus();
const latin1 = (b: Uint8Array) => Buffer.from(b).toString('latin1');
/** A string's UTF-8 bytes, one latin1 character each, so it splices into a raw message. */
const utf8 = (s: string) => Buffer.from(s, 'utf8').toString('latin1');

/** Pieces that matter to a MIME, header, HTML or quoting parser. */
const TOKENS = [
    '\r\n',
    '\n',
    '\r',
    '\r\n\r\n',
    '\r\n ',
    '--',
    '--p\r\n',
    '--p--',
    'Content-Type: multipart/mixed; boundary="p"\r\n',
    'Content-Type: text/html; charset=utf-8\r\n',
    'Content-Type: message/rfc822\r\n',
    'Content-Transfer-Encoding: base64\r\n',
    'Content-Transfer-Encoding: quoted-printable\r\n',
    'Content-Disposition: attachment; filename="x.bin"\r\n',
    // An attachment's name (4.4d): RFC 2231 extended values and continuations, quoting, paths.
    "Content-Disposition: attachment; filename*=UTF-8''%E2%82%AC%2F..%5C.txt\r\n",
    'Content-Disposition: attachment; filename*0="a"; filename*1*=%41; filename*2="\\"\r\n',
    'Content-Type: application/pdf; name="=?utf-8?Q?a=2Fb?="\r\n',
    '; filename="',
    '\\"',
    '../',
    '%',
    '=?utf-8?B?',
    '=?x-unknown?Q?',
    '?=',
    '=',
    '=\r\n',
    '=ZZ',
    '<',
    '>',
    '<blockquote>',
    '</blockquote>',
    '<blockquote',
    '<li',
    '<p ',
    '<br',
    '<scr<script>ipt>',
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '&#x',
    '&lt;script&gt;',
    '&#60;svg onload=alert(1)&#62;',
    '\u0000',
    utf8('‮'),
    utf8('⁦'),
    utf8('​'),
    utf8('Принтер'),
    'ÿþ',
    'On Mon, 2 Feb 2026 at 09:00, A <a@b.c> wrote:',
    '> ',
    '-- ',
    'From: x\r\nSent: y\r\n',
    'Subject: ',
    'From: ',
    'Authentication-Results: mx.inbound.test; dmarc=pass header.from=example.com\r\n',
    '(',
    ')',
    '"',
    '@',
    'a',
    ' ',
];

type Op =
    | { kind: 'insert'; at: number; token: string }
    | { kind: 'delete'; at: number; len: number }
    | { kind: 'repeat'; at: number; len: number; times: number }
    | { kind: 'pad'; at: number; token: string; bytes: number }
    | { kind: 'byte'; at: number; byte: number }
    | { kind: 'truncate'; at: number };

const tokenArb = fc.oneof({ weight: 4, arbitrary: fc.constantFrom(...TOKENS) }, { weight: 1, arbitrary: fc.string({ unit: 'binary', maxLength: 12 }).map(utf8) });
const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ kind: fc.constant('insert' as const), at: fc.nat(), token: tokenArb }),
    fc.record({ kind: fc.constant('delete' as const), at: fc.nat(), len: fc.integer({ min: 1, max: 200 }) }),
    fc.record({ kind: fc.constant('repeat' as const), at: fc.nat(), len: fc.integer({ min: 1, max: 80 }), times: fc.integer({ min: 2, max: 2_000 }) }),
    fc.record({ kind: fc.constant('pad' as const), at: fc.nat(), token: tokenArb.filter((t) => t.length > 0), bytes: fc.integer({ min: 1_000, max: 200_000 }) }),
    fc.record({ kind: fc.constant('byte' as const), at: fc.nat(), byte: fc.integer({ min: 0, max: 255 }) }),
    fc.record({ kind: fc.constant('truncate' as const), at: fc.nat() }),
);

function mutate(seed: string, ops: Op[]): string {
    let m = seed;
    for (const op of ops) {
        const at = m.length === 0 ? 0 : op.at % (m.length + 1);
        switch (op.kind) {
            case 'insert':
                m = m.slice(0, at) + op.token + m.slice(at);
                break;
            case 'delete':
                m = m.slice(0, at) + m.slice(at + op.len);
                break;
            case 'repeat': {
                const piece = m.slice(at, at + op.len);
                m = m.slice(0, at) + piece.repeat(op.times) + m.slice(at + op.len);
                break;
            }
            case 'pad':
                m = m.slice(0, at) + op.token.repeat(Math.ceil(op.bytes / op.token.length)) + m.slice(at);
                break;
            case 'byte':
                m = m.slice(0, at) + String.fromCharCode(op.byte) + m.slice(at + 1);
                break;
            case 'truncate':
                m = m.slice(0, at);
                break;
        }
        if (m.length > FUZZ_MESSAGE_MAX_BYTES) m = m.slice(0, FUZZ_MESSAGE_MAX_BYTES);
    }
    return m;
}

const messageArb = fc.tuple(fc.constantFrom(...corpus), fc.array(opArb, { maxLength: 6 })).map(([seed, ops]) => ({ seed: seed.name, raw: Buffer.from(mutate(latin1(seed.bytes), ops), 'latin1') }));

/** The number of elements an HTML reading of `text` holds. */
function elementsIn(text: string): number {
    let n = 0;
    sanitizeHtml(text, {
        allowedTags: false,
        allowedAttributes: false,
        allowVulnerableTags: true,
        transformTags: {
            '*': (tagName, attribs) => {
                n++;
                return { tagName, attribs };
            },
        },
    });
    return n;
}

/** The stored title, as `cleanTitle` (`src/app-layer/usecases/intake-request.ts`) makes it. */
const storedTitle = (t: string) =>
    sanitizePlainText(t)
        .replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);

function checkContent(raw: Uint8Array): void {
    const c = contentFromRaw(raw, { emailId: 'em_fuzz', authservId: 'mx.inbound.test' });
    expect(c.title.length).toBeGreaterThanOrEqual(1);
    expect(c.title.length).toBeLessThanOrEqual(MAX_TITLE);
    expect(c.title).not.toMatch(/[\u0000-\u001f\u007f]/);
    if (c.body !== null) {
        expect(c.body.length).toBeGreaterThanOrEqual(1);
        expect(c.body.length).toBeLessThanOrEqual(MAX_BODY);
        expect(elementsIn(sanitizePlainText(c.body))).toBe(0);
    }
    expect(elementsIn(storedTitle(c.title))).toBe(0);
    if (c.fromAddress !== null) {
        expect(c.fromAddress).toMatch(/^[^\s<>]+$/);
        expect(c.fromAddress).toContain('@');
    }
    if (c.fromName !== null) expect(c.fromName).not.toMatch(/[\u0000-\u001f\u007f]/);
    const lines = latin1(raw).split('\n').length;
    expect(Number.isInteger(c.attachmentCount)).toBe(true);
    expect(c.attachmentCount).toBeGreaterThanOrEqual(0);
    expect(c.attachmentCount).toBeLessThanOrEqual(lines + 1);
    expect(c.dedupeHash).toMatch(/^[0-9a-f]{64}$/);
    // The attachment parts (4.4d): no more than the walk's part cap and the count it reports, each name
    // bounded, free of controls and path separators, and each part's bytes decoded without throwing,
    // never more bytes than the part holds.
    expect(c.attachmentParts.length).toBeLessThanOrEqual(Math.min(MAX_PARTS, c.attachmentCount));
    for (const part of c.attachmentParts) {
        if (part.name !== null) {
            expect(part.name.length).toBeGreaterThanOrEqual(1);
            expect(Array.from(part.name).length).toBeLessThanOrEqual(MAX_NAME_LENGTH);
            expect(part.name).not.toMatch(/[\u0000-\u001f\u007f/\\]/);
        }
        expect(decodeAttachmentPart(part).byteLength).toBeLessThanOrEqual(part.body.length);
    }
    // Decoding never grows text past its bytes; a part's lines are rejoined with
    // CRLF, so a part written with bare LFs can at most double.
    const parsed = parseEmail(raw);
    expect((parsed.text ?? '').length).toBeLessThanOrEqual(2 * raw.byteLength);
    expect((parsed.html ?? '').length).toBeLessThanOrEqual(2 * raw.byteLength);
}

describe('the inbound email parsers (fuzzed, from the seed corpus)', () => {
    it('reads every corpus message as it is', () => {
        expect(corpus.length).toBeGreaterThanOrEqual(11);
        for (const m of corpus) checkContent(m.bytes);
    });

    it(
        'never throws, finishes in under 50 ms and bounds its output, for any mutated message',
        () => {
            assertFuzz(
                fc.property(messageArb, ({ raw }) => {
                    checkContent(raw);
                    const ms = bestTimeMs(() => contentFromRaw(raw, { emailId: 'em_fuzz', authservId: 'mx.inbound.test' }), PER_MESSAGE_MS);
                    expect(ms).toBeLessThanOrEqual(PER_MESSAGE_MS);
                }),
            );
        },
        fuzzTimeout(60),
    );

    it(
        'decodes encoded words without throwing, never longer than the input, and a display header holds no control character',
        () => {
            const wordish = fc.array(fc.constantFrom('=?', '?=', 'utf-8', 'iso-8859-1', 'x-bogus', '?B?', '?Q?', '?b?', 'QUJD', '=4', '=41', '_', ' ', '\r\n', '\t', '\u0000', '*', 'a'), { maxLength: 40 }).map((p) => p.join(''));
            assertFuzz(
                fc.property(fc.oneof(wordish, fc.string({ maxLength: 200 })), (value) => {
                    expect(decodeEncodedWords(value).length).toBeLessThanOrEqual(value.length);
                    expect(displayHeader(value)).not.toMatch(/[\u0000-\u001f\u007f]/);
                }),
            );
        },
        fuzzTimeout(1),
    );

    it(
        'turns any long hostile run into text in linear time, and what is stored holds no element',
        () => {
            const piece = fc.constantFrom('<', '>', '<li', '<p ', '<br', '<i>', '<b>x', '<div>', '<blockquote', '</blockquote', '&#x', '&lt;', '(', '"', 'a', ' ', '\n', 'On x wrote:', '> ', '=?a?B?', '?=', '<scr<script>ipt>');
            /** A short prefix, one short unit repeated to `max`, a short suffix. */
            const hostile = (max: number) =>
                fc
                    .tuple(fc.array(piece, { maxLength: 2 }), fc.array(piece, { minLength: 1, maxLength: 2 }), fc.array(piece, { maxLength: 2 }), fc.integer({ min: Math.floor(max / 4), max }))
                    .map(([pre, unit, post, n]) => pre.join('') + unit.join('').repeat(Math.ceil(n / unit.join('').length)) + post.join(''));
            assertFuzz(
                // Each at the most the content code hands it: `MAX_HTML_SCAN` of HTML,
                // `MAX_TEXT_SCAN` of text, `MAX_HEADER_SCAN` of a header.
                fc.property(hostile(MAX_HTML_SCAN), hostile(MAX_TEXT_SCAN), hostile(MAX_HEADER_SCAN), (html, text, header) => {
                    expect(bestTimeMs(() => htmlToText(html), PER_MESSAGE_MS)).toBeLessThanOrEqual(PER_MESSAGE_MS);
                    expect(bestTimeMs(() => stripQuotedHistory(text), PER_MESSAGE_MS)).toBeLessThanOrEqual(PER_MESSAGE_MS);
                    expect(bestTimeMs(() => displayHeader(header), PER_MESSAGE_MS)).toBeLessThanOrEqual(PER_MESSAGE_MS);
                    expect(elementsIn(sanitizePlainText(htmlToText(html).slice(0, MAX_BODY)))).toBe(0);
                }),
                { scale: 0.5 },
            );
        },
        fuzzTimeout(200, 0.5),
    );
});

describe("the inbound email parsers: an attachment's name (4.4d)", () => {
    it(
        'reads any parameter list in linear time, and a name is bounded and free of controls and path separators',
        () => {
            const piece = fc.constantFrom('filename', 'name', '*', '*0', '*1*', '*63', '=', ';', '"', '\\', "'", "UTF-8''", '%', '%2F', '%5C', '%00', '%E2%82', '/', '\\', '..', '=?utf-8?B?', '?=', 'a', ' ', '\t');
            const params = fc.array(piece, { maxLength: 60 }).map((p) => `attachment; ${p.join('')}`);
            const huge = fc
                .tuple(fc.array(piece, { minLength: 1, maxLength: 4 }), fc.integer({ min: 1_000, max: 200_000 }))
                .map(([unit, n]) => `attachment; filename*0*=${unit.join('').repeat(Math.ceil(n / Math.max(1, unit.join('').length)))}`);
            assertFuzz(
                fc.property(fc.oneof(params, huge, fc.string({ maxLength: 300 })), fc.oneof(params, fc.string({ maxLength: 100 })), (disposition, type) => {
                    const h = { get: (n: string) => (n === 'content-disposition' ? disposition : n === 'content-type' ? type : null), all: () => [] };
                    const name = attachmentName(h);
                    if (name !== null) {
                        expect(Array.from(name).length).toBeLessThanOrEqual(MAX_NAME_LENGTH);
                        expect(name).not.toMatch(/[\u0000-\u001f\u007f/\\]/);
                        expect(name.trim()).toBe(name);
                    }
                    for (const [k] of headerParams(disposition)) expect(k).toBe(k.toLowerCase());
                    expect(bestTimeMs(() => attachmentName(h), PER_MESSAGE_MS)).toBeLessThanOrEqual(PER_MESSAGE_MS);
                }),
            );
        },
        fuzzTimeout(30),
    );

    it('reads no more than its scan of a parameter list, so a name past it is none', () => {
        const disposition = `attachment; ${'x'.repeat(MAX_NAME_PARAM_SCAN)}; filename="late.pdf"`;
        expect(attachmentName({ get: (n: string) => (n === 'content-disposition' ? disposition : null), all: () => [] })).toBeNull();
    });
});

/** The hostile shapes at the raw message's cap, each a header or a part made of one unit repeated to 10 MB. */
const AT_CAP_SHAPES: Array<{ name: string; message: (fill: (unit: string) => string) => string }> = [
    // Issue #221: each nested multipart split the whole body into lines and joined it again (2.4 s at the cap).
    { name: 'a run of line breaks in a nested part', message: (f) => `Content-Type: multipart/mixed; boundary=o\r\n\r\n--o\r\nContent-Type: multipart/alternative; boundary=a\r\n\r\n--a${f('\n')}\r\n\r\nhi\r\n--a--\r\n--o--` },
    { name: 'unclosed blockquotes in HTML', message: (f) => `Content-Type: text/html\r\n\r\n${f('<blockquote')}` },
    { name: 'unclosed list items in HTML', message: (f) => `Content-Type: text/html\r\n\r\n${f('<li')}` },
    { name: 'unclosed paragraphs in HTML', message: (f) => `Content-Type: text/html\r\n\r\n${f('<p ')}` },
    { name: 'balanced HTML', message: (f) => `Content-Type: text/html\r\n\r\n${f('<div><b>x</b></div>')}` },
    { name: 'unclosed nested tags in HTML', message: (f) => `Content-Type: text/html\r\n\r\n${f('<i>')}` },
    { name: 'unclosed nested tags with text in HTML', message: (f) => `Content-Type: text/html\r\n\r\n${f('<b>x')}` },
    { name: 'a From display name of nested tags', message: (f) => `From: "${f('<i>')}" <a@b.c>\r\n\r\nx` },
    { name: 'a From with no @', message: (f) => `From: ${f('a')}\r\n\r\nx` },
    { name: 'a From of unclosed brackets and @', message: (f) => `From: <${f('a@')}\r\n\r\nx` },
    { name: 'an Authentication-Results of open comments', message: (f) => `Authentication-Results: mx.inbound.test; ${f('(')}\r\nFrom: a@b.c\r\n\r\nx` },
    { name: 'an Authentication-Results of one long word', message: (f) => `Authentication-Results: mx.inbound.test; dkim=pass ${f('a')}\r\nFrom: a@b.c\r\n\r\nx` },
    { name: 'tiny parts past the cap', message: (f) => `Content-Type: multipart/mixed; boundary=b\r\n\r\n${f('--b\r\n\r\n')}` },
    { name: 'long plain lines', message: (f) => `From: a@b.c\r\n\r\n${f('hello world\r\n')}` },
    { name: 'quoted history lines', message: (f) => `From: a@b.c\r\n\r\n${f('> On x wrote:\r\n')}` },
    { name: 'quoted-printable soft breaks', message: (f) => `Content-Transfer-Encoding: quoted-printable\r\n\r\n${f('=41=\r\n')}` },
    { name: 'a folded subject', message: (f) => `Subject: ${f('word\r\n ')}\r\n\r\nx` },
    { name: 'encoded words', message: (f) => `Subject: ${f('=?utf-8?B?QUJD?= ')}\r\n\r\nx` },
    // An attachment's name (4.4d): a disposition of one long parameter list, of RFC 2231 continuations, of quotes.
    { name: 'a filename of one long word', message: (f) => `Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Disposition: attachment; filename="${f('a')}"\r\n\r\nx\r\n--b--` },
    { name: 'a disposition of continuations', message: (f) => `Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Disposition: attachment${f('; filename*0*=%41')}\r\n\r\nx\r\n--b--` },
    { name: 'a disposition of escaped quotes', message: (f) => `Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Disposition: attachment; filename="${f('\\"')}\r\n\r\nx\r\n--b--` },
    { name: 'tiny named attachments past the part cap', message: (f) => `Content-Type: multipart/mixed; boundary=b\r\n\r\n${f('--b\r\nContent-Disposition: attachment; filename=a\r\n\r\nx\r\n')}` },
];

describe('the inbound email parsers at the raw message cap (10 MB)', () => {
    it.each(AT_CAP_SHAPES.map((s) => [s.name, s] as const))(
        'reads %s in linear time',
        (_name, shape) => {
            const room = RAW_EMAIL_MAX_BYTES - 200;
            const raw = Buffer.from(shape.message((unit) => unit.repeat(Math.floor(room / unit.length))), 'latin1');
            expect(raw.byteLength).toBeLessThanOrEqual(RAW_EMAIL_MAX_BYTES);
            expect(bestTimeMs(() => contentFromRaw(raw, { emailId: 'em_cap', authservId: 'mx.inbound.test' }), AT_CAP_MS, 2)).toBeLessThanOrEqual(AT_CAP_MS);
        },
        30_000,
    );

    it(
        "decodes an attachment of the whole cap (base64 and quoted-printable) in linear time (4.4d)",
        () => {
            const room = RAW_EMAIL_MAX_BYTES - 300;
            for (const [encoding, unit] of [['base64', 'QUJD\r\n'], ['quoted-printable', '=41=\r\n']] as const) {
                const raw = Buffer.from(`Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Disposition: attachment; filename=a.bin\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\n${unit.repeat(Math.floor(room / unit.length))}\r\n--b--`, 'latin1');
                const part = contentFromRaw(raw, { emailId: 'em_cap' }).attachmentParts[0]!;
                expect(bestTimeMs(() => decodeAttachmentPart(part), AT_CAP_MS, 2)).toBeLessThanOrEqual(AT_CAP_MS);
            }
        },
        30_000,
    );
});

describe('the inbound email parsers: the linear HTML rewrites answer as the patterns they replaced', () => {
    /** `htmlToText` before H2f, whole, kept as the reference on inputs too short to blow up. */
    function legacyHtmlToText(html: string): string {
        const blocks = html
            .replace(/<blockquote\b[\s\S]*?<\/blockquote\s*>/gi, '\n')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<li\b[^>]*>/gi, '\n- ')
            .replace(/<\/(p|div|tr|h[1-6]|table|ul|ol|section|article|header|footer)\s*>/gi, '\n')
            .replace(/<(p|div|tr|h[1-6]|table|ul|ol)\b[^>]*>/gi, '\n');
        const stripped = sanitizeHtml(blocks, { allowedTags: [], allowedAttributes: {}, nonTextTags: ['script', 'style', 'head', 'title', 'noscript', 'textarea', 'option'] });
        return decodeEntities(stripped)
            .split('\n')
            .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
            .join('\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }

    it(
        'gives the same text for any short HTML',
        () => {
            const piece = fc.constantFrom('<blockquote>', '<BLOCKQUOTE x>', '</blockquote>', '</blockquote >', '<blockquote', '<li>', '<li', '<LI class=a>', '<p>', '<p ', '</p>', '<br>', '<br/>', '<br', '<div>', '</div >', '>', '<', 'a', ' ', '\n', 'x', '&amp;');
            assertFuzz(
                fc.property(fc.array(piece, { maxLength: 24 }).map((p) => p.join('')), (html) => {
                    expect(htmlToText(html)).toBe(legacyHtmlToText(html));
                }),
            );
        },
        fuzzTimeout(2),
    );
});

/**
 * `htmlToText` before issue #194 (decision 682), whole, kept as the reference: each
 * `<` that cannot open a tag written as `&lt;`, which the sanitiser decodes one by one.
 */
function entityLtHtmlToText(html: string): string {
    const withoutQuoteBlocks = (s: string): string => {
        const open = /<blockquote\b/gi;
        const close = /<\/blockquote\s*>/gi;
        let out = '';
        let from = 0;
        for (;;) {
            open.lastIndex = from;
            const o = open.exec(s);
            if (!o) break;
            close.lastIndex = o.index + o[0].length;
            const c = close.exec(s);
            if (!c) break;
            out += `${s.slice(from, o.index)}\n`;
            from = c.index + c[0].length;
        }
        return out + s.slice(from);
    };
    const replaceBeforeLastGt = (s: string, pattern: RegExp, replacement: string): string => {
        const end = s.lastIndexOf('>') + 1;
        return s.slice(0, end).replace(pattern, replacement) + s.slice(end);
    };
    let blocks = replaceBeforeLastGt(withoutQuoteBlocks(html), /<br\s*\/?>/gi, '\n');
    blocks = replaceBeforeLastGt(blocks, /<li\b[^>]*>/gi, '\n- ');
    blocks = replaceBeforeLastGt(blocks, /<\/(p|div|tr|h[1-6]|table|ul|ol|section|article|header|footer)\s*>/gi, '\n');
    blocks = replaceBeforeLastGt(blocks, /<(p|div|tr|h[1-6]|table|ul|ol)\b[^>]*>/gi, '\n').replace(/<(?![A-Za-z/!?])/g, '&lt;');
    const stripped = sanitizeHtml(blocks, { allowedTags: [], allowedAttributes: {}, nonTextTags: ['script', 'style', 'head', 'title', 'noscript', 'textarea', 'option'] });
    return decodeEntities(stripped)
        .split('\n')
        .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/** The C1 controls, among them every stand-in `htmlToText` may write for a `<`. */
const C1_CONTROLS = Array.from({ length: 32 }, (_, i) => String.fromCharCode(0x80 + i)).join('');

describe("the inbound email parsers: a run of '<' written as stand-ins answers as '&lt;' did (issue #194)", () => {
    it(
        'gives the same text as the entity escape for any short HTML, hostile entities and raw-text elements included',
        () => {
            const piece = fc.constantFrom(
                // Runs of `<` that cannot open a tag, and what sits next to them.
                '<', '<', '<>', '<<', '< ', '<=', '<3', '<-', '<.', '<;', '>', '&', ';', '#', 'x', '0', 'a', ' ', '\n', '\t', '\r',
                // References: the escape's own, the decoder's named ones, invalid and out-of-range code points, the C1 remap.
                '&lt;', '&lt', '&LT;', '&#60;', '&#x3c;', '&#x3C', '&amp;', '&amp', '&amp;lt;', '&gt;', '&quot;', '&nbsp;', '&not', '&notin;', '&Afr;',
                '&#xE000;', '\uE000', '\u0000', '&#0;', '&#x0;', '&#x110000;', '&#1114112;', '&#xD800;', '&#xDFFF;', '\uD800', '\uDFFF', '&#x1D7FF;',
                '&#128;', '&#x80;', '&#x9F;', '&#129;', '&#x8D;', '&#x85', '&#133;', '\u0080', '\u0081', '\u0082', '\u009f', C1_CONTROLS,
                // Tags, attributes, comments, declarations.
                '<p>', '</p>', '<p ', '<br>', '<li>', '<li', '<div>', '</div>', '<i>', '<b>', '</b>', '<a href="<">', '<a <>', 'title="', '"', "'", '=', '/>',
                '<blockquote>', '</blockquote>', '<!--', '-->', '<!x', '<?x', '<!doctype html>', '<scr<script>ipt>', '<script<>', '<xmp<>',
                // Elements whose text is dropped, or kept without decoding references.
                '<script>', '</script>', '<style>', '</style>', '<title>', '</title>', '<textarea>', '</textarea>', '<option>', '<head>',
                '<xmp>', '</xmp>', '<XMP>', '<iframe>', '</iframe>', '<noembed>', '</noembed>', '<noframes>', '<plaintext>', '<noscript>', '</noscript>',
                '<svg>', '</svg>', '<math>', '<![CDATA[', ']]>',
            );
            const html = fc.oneof(
                { weight: 4, arbitrary: fc.array(piece, { maxLength: 40 }).map((p) => p.join('')) },
                { weight: 1, arbitrary: fc.array(fc.oneof(piece, fc.string({ unit: 'binary', maxLength: 6 })), { maxLength: 30 }).map((p) => p.join('')) },
                { weight: 1, arbitrary: fc.string({ unit: fc.constantFrom('<', '>', '&', 'l', 't', ';', '#', 'x', '8', '0', '\u0080', 'a', ' '), maxLength: 60 }) },
            );
            assertFuzz(
                fc.property(html, (h) => {
                    expect(htmlToText(h)).toBe(entityLtHtmlToText(h));
                }),
            );
        },
        fuzzTimeout(2),
    );

    it('keeps the escape where a reference is read as text or a stand-in could be read back from the input', () => {
        // `<xmp>`, `<noembed>`, `<noframes>` and `<plaintext>` keep `&lt;` as written; so does an iframe nested past the sanitiser's depth.
        expect(htmlToText('<xmp>1 < 2</xmp>')).toBe('1 &lt; 2');
        expect(htmlToText('<plaintext><<>')).toBe('&lt;&lt;>');
        const nested = `${'<iframe>'.repeat(10)}a < b`;
        expect(htmlToText(nested)).toBe(entityLtHtmlToText(nested));
        expect(htmlToText(nested)).toContain('a &lt; b');
        // The input's own C1 controls: the stand-in is another one, or the escape when all are present.
        for (const h of ['\u0080 < \u0082 <<', `${C1_CONTROLS} < x`, '&#128; < &#x80;']) expect(htmlToText(h)).toBe(entityLtHtmlToText(h));
        expect(htmlToText('&#128;<')).toBe('€<');
    });

    it("turns a 32 KB run of '<>' or '<' into text inside the bound (FC_SEED=771549099)", () => {
        // The sanitiser decoded one `&lt;` per `<`: 50.24 ms on a loaded runner, against 50.
        for (const unit of ['<>', '<']) {
            const html = unit.repeat(MAX_HTML_SCAN / unit.length);
            expect(bestTimeMs(() => htmlToText(html), PER_MESSAGE_MS)).toBeLessThanOrEqual(PER_MESSAGE_MS);
            expect(htmlToText(html)).toBe(entityLtHtmlToText(html));
        }
    });
});

/** `splitMultipart` before issue #221 (decision 683), whole, kept as the reference: the body split into lines, each part's joined again. */
function linesSplitMultipart(body: string, boundary: string): string[] {
    const delimiter = `--${boundary}`;
    const lines = body.split(/\r?\n/);
    const parts: string[] = [];
    let current: string[] | null = null;
    for (const line of lines) {
        const trimmed = line.trimEnd();
        if (trimmed === `${delimiter}--`) {
            if (current) parts.push(current.join('\r\n'));
            current = null;
            break;
        }
        if (trimmed === delimiter) {
            if (current) parts.push(current.join('\r\n'));
            current = [];
            continue;
        }
        if (current) current.push(line);
    }
    if (current) parts.push(current.join('\r\n'));
    return parts;
}

const LINES_CUT_AT = [/^On .{1,300}wrote:\s*$/i, /^-{2,}\s*Original Message\s*-{2,}/i, /^-{2,}\s*Forwarded message\s*-{2,}/i, /^Le .{1,300} a écrit\s*:\s*$/i, /^Am .{1,300} schrieb .{1,200}:\s*$/i, /^_{10,}\s*$/];

/** `stripQuotedHistory` before issue #221 (decision 683), whole, kept as the reference: the text split into lines. */
function linesStripQuotedHistory(text: string): string {
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const kept: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const t = line.trim();
        if (LINES_CUT_AT.some((re) => re.test(t))) break;
        if (/^On .{1,200}$/i.test(t) && /wrote:\s*$/i.test((lines[i + 1] ?? '').trim()) && !/wrote:/i.test(t)) break;
        if (/^From:\s.+/i.test(t) && lines.slice(i + 1, i + 5).some((l) => /^(Sent|Date):\s/i.test(l.trim()))) break;
        if (line === '-- ' || t === '--') break;
        if (t.startsWith('>')) continue;
        kept.push(line.trimEnd());
    }
    return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Quoted-printable decoding before issue #221, whole, kept as the reference: a list of bytes, a pattern tested at each `=`. */
function listDecodeQuotedPrintable(body: string): Uint8Array {
    const soft = body.replace(/=\r?\n/g, '');
    const bytes: number[] = [];
    for (let i = 0; i < soft.length; i++) {
        const c = soft[i]!;
        if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(soft.slice(i + 1, i + 3))) {
            bytes.push(parseInt(soft.slice(i + 1, i + 3), 16));
            i += 2;
        } else bytes.push(c.charCodeAt(0) & 0xff);
    }
    return Uint8Array.from(bytes);
}

/** One piece repeated: the long runs of line breaks and delimiters a hostile message is made of. */
const repeated = (piece: fc.Arbitrary<string>) => fc.tuple(piece, fc.integer({ min: 1, max: 3_000 })).map(([p, n]) => p.repeat(n));
/** Pieces, some of them repeated, and a few random characters, joined. */
const textOf = (piece: fc.Arbitrary<string>) =>
    fc
        .array(fc.oneof({ weight: 5, arbitrary: piece }, { weight: 1, arbitrary: repeated(piece) }, { weight: 1, arbitrary: fc.string({ unit: 'binary', maxLength: 4 }) }), { maxLength: 40 })
        .map((p) => p.join(''));

describe('the inbound email parsers: the walks over lines answer as the splits they replaced (issue #221)', () => {
    it(
        "splits any multipart body as the line split did, at every level down to the depth cap",
        () => {
            const boundaries = ['b', '=_x', '-', 'a b', 'b ', 'b\r', 'é'];
            const body = (b: string) =>
                textOf(
                    fc.constantFrom(
                        '\n', '\r\n', '\r', '\r\r\n', '\n\n', `--${b}`, `--${b}--`, `--${b} `, `--${b}\t`, `--${b}\u00a0`, `--${b}x`, `--${b}-- `, '--', `-${b}`,
                        ' ', 'x', 'é', '😀', '\u0100', 'Content-Type: text/plain\r\n\r\n', `Content-Type: multipart/mixed; boundary="${b}"\r\n\r\n`,
                    ),
                );
            /** Both splits, then each part split again as a nested multipart would be, to one level past the walk's cap. */
            const same = (text: string, b: string, depth: number): void => {
                const parts = linesSplitMultipart(text, b);
                expect(splitMultipart(text, b)).toEqual(parts);
                if (depth <= MAX_DEPTH) for (const part of parts) same(part, b, depth + 1);
            };
            assertFuzz(
                fc.property(
                    fc.constantFrom(...boundaries).chain((b) => fc.tuple(fc.constant(b), body(b))),
                    ([b, text]) => same(text, b, 0),
                ),
            );
        },
        fuzzTimeout(5),
    );

    it(
        'strips any text as the line split did: quotes, quote headers, signatures and runs of line breaks',
        () => {
            const piece = fc.constantFrom(
                'On Mon, 2 Feb 2026 at 09:00, A <a@b.c> wrote:', 'On Mon, 2 Feb 2026 at 09:00, A <a@b.c>', 'wrote:', 'on x wrote:', 'ON x', '> ', '>', ' > q',
                'From: x', 'from: Ada', 'From:', 'Sent: y', 'Date: z', 'sent: y', '-- ', '--', ' -- ', '-----Original Message-----', '---------- Forwarded message ----------',
                'Le lun. 3 févr. 2026, Ada a écrit :', 'Am Mo, 3. Feb. 2026 schrieb Ada:', '__________', '_________',
                '\n', '\r\n', '\r', '\n\n\n', ' ', '\t', '\u00a0', '\u2028', '\ufeff', 'a', 'o', 'O', 'ſ', 'K', 'x', 'L', 'A',
            );
            assertFuzz(
                fc.property(textOf(piece), (text) => {
                    expect(stripQuotedHistory(text)).toBe(linesStripQuotedHistory(text));
                }),
            );
        },
        fuzzTimeout(2),
    );

    it(
        'decodes any quoted-printable body to the bytes the list of bytes held',
        () => {
            const piece = fc.constantFrom('=', '=4', '=41', '=4G', 'G4', '=ff', '=FF', '=fF', '=\r\n', '=\n', '=\r', '==41', 'a', '\n', '\r\n', 'é', '\u0100', '😀', ' ');
            assertFuzz(
                fc.property(textOf(piece), (body) => {
                    expect(Buffer.from(decodeAttachmentPart({ name: null, encoding: 'quoted-printable', body })).equals(Buffer.from(listDecodeQuotedPrintable(body)))).toBe(true);
                }),
            );
        },
        fuzzTimeout(2),
    );
});

describe('the inbound email parsers: examples the fuzzing found (H2f)', () => {
    it('turns a run of unclosed list items into text in linear time (seed 874120566)', () => {
        // `/<li\b[^>]*>/gi` scanned to the end of the text from every `<li`: 120 KB took 3.5 s.
        expect(bestTimeMs(() => htmlToText('<li'.repeat(40_000)), PER_MESSAGE_MS)).toBeLessThanOrEqual(PER_MESSAGE_MS);
        expect(bestTimeMs(() => htmlToText('<p '.repeat(40_000)), PER_MESSAGE_MS)).toBeLessThanOrEqual(PER_MESSAGE_MS);
        expect(htmlToText('<ul><li>one<li>two</ul>')).toBe('- one\n- two');
    });

    it('drops quoted blocks, and reads a run of unclosed ones in linear time (seed -1637463199)', () => {
        // `/<blockquote\b[\s\S]*?<\/blockquote\s*>/gi`: a megabyte of unclosed quotes took 33 s.
        expect(bestTimeMs(() => htmlToText('<blockquote'.repeat(10_000)), PER_MESSAGE_MS)).toBeLessThanOrEqual(PER_MESSAGE_MS);
        expect(htmlToText('<p>Yes.</p><blockquote>old<blockquote>older</blockquote>tail</blockquote><p>Ada</p>')).toBe('Yes.\n\ntail\nAda');
        expect(htmlToText('<p>Keep</p><blockquote>no end')).toBe('Keep\nno end');
    });

    it('reads the HTML of a 10 MB message of nested unclosed tags in milliseconds (the at-cap shapes)', () => {
        // The HTML sanitiser's time grows with the square of unclosed nesting; the
        // whole part was converted before, so `<i>` repeated to 10 MB held the worker for minutes.
        const raw = Buffer.from(`Content-Type: text/html\r\n\r\n${'<i>'.repeat(3_000_000)}`, 'latin1');
        expect(bestTimeMs(() => contentFromRaw(raw, { emailId: 'em_cap' }), AT_CAP_MS, 2)).toBeLessThanOrEqual(AT_CAP_MS);
    });

    it('reads a nested message of 240 KB of line breaks inside the bound (FC_SEED=899232855, issue #221)', () => {
        // The shrunk case of 2026-12-16: the alternative part's first line followed by 238,915 LFs.
        // Each nested multipart split the whole body into lines and joined it again, and the
        // quote stripping split the text: 58 ms on the development machine, against 50.
        const seed = latin1(corpus.find((m) => m.name === 'nested-mixed-related.eml')!.bytes);
        const at = seed.indexOf('--alt\r\n') + '--alt'.length;
        const raw = Buffer.from(`${seed.slice(0, at)}${'\n'.repeat(238_915)}${seed.slice(at)}`, 'latin1');
        checkContent(raw);
        expect(bestTimeMs(() => contentFromRaw(raw, { emailId: 'em_fuzz', authservId: 'mx.inbound.test' }), PER_MESSAGE_MS)).toBeLessThanOrEqual(PER_MESSAGE_MS);
        expect(contentFromRaw(raw, { emailId: 'em_fuzz' }).attachmentCount).toBe(contentFromRaw(Buffer.from(seed, 'latin1'), { emailId: 'em_fuzz' }).attachmentCount);
    });

    it('strips 100,000 characters of short lines and blank lines in linear time (issue #221, found replaying FC_SEED=899232855)', () => {
        // The first walk read the end of the text it was joining before each blank line,
        // which flattens it every time: quadratic, 125 ms here (FC_PATH=1909:4:3:7:6:0:…).
        for (const text of ['a\n\n'.repeat(33_000), '\n'.repeat(100_000), 'a\n'.repeat(50_000)]) {
            expect(bestTimeMs(() => stripQuotedHistory(text), PER_MESSAGE_MS)).toBeLessThanOrEqual(PER_MESSAGE_MS);
            expect(stripQuotedHistory(text)).toBe(linesStripQuotedHistory(text));
        }
    });

    it("an attachment's name cut at its length ends on no space (4.4d)", () => {
        // FC_SEED=-857909086: continuations of "*1*" and tabs, cut mid-run on a space.
        const disposition = `attachment; filename*0*=${'\t*1*'.repeat(300)}`;
        const name = attachmentName({ get: (n: string) => (n === 'content-disposition' ? disposition : null), all: () => [] })!;
        expect(name.length).toBeLessThanOrEqual(MAX_NAME_LENGTH);
        expect(name).toBe(name.trim());
    });
});

describe('the inbound email parsers: a sender that imitates an ASCII address (H2f)', () => {
    it('never verifies a From spelt with the Kelvin sign, even under a trusted DMARC pass naming it', () => {
        const raw = (from: string) =>
            Buffer.from(`Authentication-Results: mx.inbound.test; dmarc=pass header.from=${from.split('@')[1]}\r\nFrom: ${from}\r\nSubject: hi\r\n\r\nbody\r\n`, 'utf8');
        expect(contentFromRaw(raw('kate@kexample.com'), { emailId: 'e', authservId: 'mx.inbound.test' }).senderCheck).toBe('VERIFIED');
        const forged = contentFromRaw(raw('kate@Kexample.com'), { emailId: 'e', authservId: 'mx.inbound.test' });
        expect(forged.fromAddress).toBe('kate@Kexample.com');
        expect(forged.senderCheck).toBe('NONE');
    });
});

describe('the inbound email parsers: encoded words naming an unknown charset (H2f)', () => {
    it('decodes thousands of them in linear time (seed 2014847410)', () => {
        // Each built a decoder for the unknown label, and each build threw.
        const header = '?==?a?B?'.repeat(6_200);
        expect(bestTimeMs(() => displayHeader(header), PER_MESSAGE_MS)).toBeLessThanOrEqual(PER_MESSAGE_MS);
        expect(decodeEncodedWords('=?x-unknown-42?B?SGVsbG8=?= =?utf-8?Q?_w=C3=B6rld?=')).toBe('Hello wörld');
    });
});

describe('the inbound email parsers: a rewrite that removes the last > (H2f)', () => {
    it('turns a run of unclosed paragraphs ending in a list item into text in linear time (seed -2011118502)', () => {
        // `<li<i>` became a line break, so the run of `<p ` before it had no `>` left
        // and the paragraph pattern scanned to the end from each one: 32 KB took a third of a second.
        const html = `${'<p '.repeat(10_000)}<li<i>`;
        expect(bestTimeMs(() => htmlToText(html), PER_MESSAGE_MS)).toBeLessThanOrEqual(PER_MESSAGE_MS);
        expect(htmlToText('<p class=a>One<li>two<li<i>')).toBe('One\n- two\n-');
    });
});
