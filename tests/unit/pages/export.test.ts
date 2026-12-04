/**
 * The Markdown export and the print view's HTML (sub-phase 4.1e;
 * docs/pages.md, "Export and print"; owner decisions 351 and 365): every
 * node of the page schema written, the three added blocks without a wider
 * sanitiser, text escaped so it never becomes syntax, links only on allowed
 * targets, and references only as the caller resolved them.
 */
import { escapeMarkdownText, markdownHref, pageToMarkdown, referenceIdsOf, type PageJsonNode, type PageReferenceResolver } from '@/lib/pages/markdown';
import { pageToHtml } from '@/lib/pages/page-html';
import { sanitizeRichTextHtml } from '@/lib/security/sanitize';
import { markdownFilename } from '@/app-layer/usecases/page-version';

const text = (t: string, marks?: PageJsonNode['marks']): PageJsonNode => ({ type: 'text', text: t, ...(marks ? { marks } : {}) });
const para = (...content: PageJsonNode[]): PageJsonNode => ({ type: 'paragraph', content });
const doc = (...content: PageJsonNode[]): PageJsonNode => ({ type: 'doc', content });

const labels = { tones: { info: 'Information', success: 'Success', warning: 'Warning', danger: 'Danger' }, noAccess: 'No access', unknownPerson: 'Unknown person' };
const refs: PageReferenceResolver = {
    item: (id) => (id === 'w1' ? { key: 'ISL-1', href: '/t/acme/work-items/ISL-1' } : null),
    page: (id) => (id === 'p1' ? { title: 'Plan [draft]', href: '/t/acme/pages/p1' } : null),
    person: (id) => (id === 'u1' ? 'Ann <A>' : null),
};

describe('the Markdown export', () => {
    it('leads with the title and escapes text so it never becomes syntax', () => {
        const md = pageToMarkdown(doc(para(text('# not a heading *x* <b>&amp; [l](x) | ~'))), refs, labels, 'Title *1*');
        expect(md.startsWith('# Title \\*1\\*\n\n')).toBe(true);
        expect(md).toContain('\\# not a heading \\*x\\* \\<b\\>\\&amp; \\[l\\](x) \\| \\~');
        expect(escapeMarkdownText('a_b`c')).toBe('a\\_b\\`c');
        // A line that would start a list or an ordered list does not.
        expect(pageToMarkdown(doc(para(text('- one')), para(text('2. two'))), refs, labels)).toBe('\\- one\n\n2\\. two\n');
    });

    it('writes marks, and a link only to an allowed target', () => {
        const md = pageToMarkdown(
            doc(para(text('bold', [{ type: 'bold' }]), text(' '), text('go', [{ type: 'link', attrs: { href: 'https://example.com/a(b)' } }]), text(' '), text('bad', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }]))),
            refs,
            labels,
        );
        expect(md).toBe('**bold** [go](https://example.com/a%28b%29) bad\n');
        expect(markdownHref('javascript:alert(1)')).toBeNull();
        expect(markdownHref('//evil.example')).toBeNull();
        expect(markdownHref('/t/acme/pages/p1')).toBe('/t/acme/pages/p1');
    });

    it('fences code longer than any run of backticks in it', () => {
        const md = pageToMarkdown(doc({ type: 'codeBlock', content: [text('a ```\n<b>')] }, para(text('x ` y', [{ type: 'code' }]))), refs, labels);
        expect(md).toContain('````\na ```\n<b>\n````');
        expect(md).toContain('``x ` y``');
        // A span that starts with a backtick is padded, as CommonMark asks.
        expect(pageToMarkdown(doc(para(text('`a', [{ type: 'code' }]))), refs, labels)).toBe('`` `a ``\n');
    });

    it('writes references as the caller resolved them, never an id', () => {
        const md = pageToMarkdown(
            doc(
                para({ type: 'personMention', attrs: { id: 'u1' } }, text(' '), { type: 'personMention', attrs: { id: 'gone' } }, text(' '), { type: 'workItemMention', attrs: { id: 'w1' } }, text(' '), { type: 'pageLink', attrs: { id: 'p1' } }),
                { type: 'workItemEmbed', attrs: { id: 'hidden' } },
            ),
            refs,
            labels,
        );
        expect(md).toContain('@Ann \\<A\\> @Unknown person [ISL-1](/t/acme/work-items/ISL-1) [Plan \\[draft\\]](/t/acme/pages/p1)');
        expect(md).toContain('No access');
        expect(md).not.toMatch(/\bgone\b|\bhidden\b/);
        expect(referenceIdsOf(doc(para({ type: 'personMention', attrs: { id: 'u1' } }, { type: 'workItemMention', attrs: { id: 'w1' } }, { type: 'pageLink', attrs: { id: 'p1' } })))).toEqual({ people: ['u1'], workItems: ['w1'], pages: ['p1'] });
    });

    it('writes the three added blocks (decision 351)', () => {
        const md = pageToMarkdown(
            doc(
                { type: 'heading', attrs: { level: 2, id: 'a' }, content: [text('Scope')] },
                { type: 'heading', attrs: { level: 3, id: 'b' }, content: [text('Detail')] },
                { type: 'tableOfContents' },
                { type: 'callout', attrs: { tone: 'warning' }, content: [para(text('Careful'))] },
                { type: 'details', content: [{ type: 'detailsSummary', content: [text('More')] }, { type: 'detailsContent', content: [para(text('Hidden'))] }] },
            ),
            refs,
            labels,
        );
        expect(md).toContain('## Scope\n\n### Detail\n\n- Scope\n  - Detail\n');
        expect(md).toContain('> **Warning**\n>\n> Careful\n');
        expect(md).toContain('**More**\n\nHidden\n');
    });

    it('writes lists, nested lists and GitHub tables', () => {
        const md = pageToMarkdown(
            doc(
                { type: 'bulletList', content: [{ type: 'listItem', content: [para(text('one')), { type: 'bulletList', content: [{ type: 'listItem', content: [para(text('nested'))] }] }] }] },
                { type: 'orderedList', attrs: { start: 3 }, content: [{ type: 'listItem', content: [para(text('three'))] }] },
                {
                    type: 'table',
                    content: [
                        { type: 'tableRow', content: [{ type: 'tableHeader', content: [para(text('A|B'))] }, { type: 'tableHeader', content: [para(text('C'))] }] },
                        { type: 'tableRow', content: [{ type: 'tableCell', content: [para(text('1'))] }] },
                    ],
                },
            ),
            refs,
            labels,
        );
        expect(md).toContain('- one\n  - nested\n');
        expect(md).toContain('3. three\n');
        expect(md).toContain('| A\\|B | C |\n| --- | --- |\n| 1 |  |\n');
    });

    it('names the file from the title alone', () => {
        expect(markdownFilename('Q3 plan: "launch" / v2')).toBe('Q3 plan launch v2.md');
        expect(markdownFilename('../../etc')).toBe('etc.md');
        expect(markdownFilename('***')).toBe('page.md');
    });
});

describe("the print view's HTML", () => {
    const sample = doc(
        { type: 'heading', attrs: { level: 2, id: 'h-1' }, content: [text('Scope & <goals>')] },
        { type: 'tableOfContents' },
        para(text('x', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }]), text(' '), text('ok', [{ type: 'link', attrs: { href: 'https://example.com' } }]), text(' '), { type: 'workItemMention', attrs: { id: 'w1' } }, text(' '), { type: 'personMention', attrs: { id: 'u1' } }),
        { type: 'callout', attrs: { tone: 'danger' }, content: [para(text('Stop'))] },
        { type: 'details', content: [{ type: 'detailsSummary', content: [text('More')] }, { type: 'detailsContent', content: [para(text('Hidden'))] }] },
        { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', attrs: { colspan: 2 }, content: [para(text('wide'))] }] }] },
        { type: 'workItemEmbed', attrs: { id: 'hidden' } },
        { type: 'iframe' as string, content: [para(text('kept as text'))] },
    );
    const html = pageToHtml(sample, refs, labels, 'Title <1>');

    it('is already what the sanitiser leaves (the sanitiser is not widened)', () => {
        expect(sanitizeRichTextHtml(html)).toBe(html);
        expect(html).not.toMatch(/<(details|summary|aside|iframe|script)\b|class=|javascript:/i);
    });

    it('writes the blocks with allowed tags and links to the headings', () => {
        expect(html.startsWith('<h1>Title &lt;1&gt;</h1><h2 id="h-1">Scope &amp; &lt;goals&gt;</h2>')).toBe(true);
        expect(html).toContain('<a href="#h-1" rel="noopener noreferrer">Scope &amp; &lt;goals&gt;</a>');
        expect(html).toContain('<blockquote><p><strong>Danger</strong></p><p>Stop</p></blockquote>');
        expect(html).toContain('<p><strong>More</strong></p><p>Hidden</p>');
        expect(html).toContain('<td colspan="2"><p>wide</p></td>');
        expect(html).toContain('<a href="/t/acme/work-items/ISL-1" rel="noopener noreferrer">ISL-1</a>');
        expect(html).toContain('@Ann &lt;A&gt;');
        expect(html).toContain('<p>No access</p>');
        expect(html).toContain('<a href="https://example.com" rel="noopener noreferrer">ok</a>');
        expect(html).toContain('kept as text');
        expect(html).not.toContain('hidden');
    });
});
