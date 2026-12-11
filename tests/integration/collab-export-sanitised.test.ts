/**
 * Collaborative content is sanitised on the server before any export
 * (Hardening H4, line 3; docs/porting/maps/H4.md; docs/pages.md, "Export and
 * print"; ADR 0005 §6.7: "projections validate against the schema and drop
 * what it does not know; export and email sanitise again"; owner decision
 * 365).
 *
 * `collaboration.test.ts` shows a forged update never reaching a projection;
 * `tests/unit/pages/export.test.ts` holds the renderers over valid documents.
 * This suite holds the SECOND line: a stored projection that never passed the
 * store path (written by an earlier schema revision, restored from a backup,
 * or planted in the row) still reaches no export unsanitised. It writes the
 * hostile content straight into `PageContent` and `PageVersion` through the
 * encrypting client and reads it back through every server export: the
 * Markdown download, the print view's HTML, a version's and the current
 * content's Markdown and HTML, for a text page and a canvas; an electrical
 * design canvas's print view takes no record from a projection the canvas
 * schema refuses.
 */
import type { PrismaClient } from '@prisma/client';

import type { RequestContext } from '@/app-layer/types';
import { setElectricalDesignSettings } from '@/app-layer/usecases/electrical-design-settings';
import { createPage } from '@/app-layer/usecases/page';
import { exportPageMarkdown, getPageVersionContent, printPage } from '@/app-layer/usecases/page-version';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { sanitizeRichTextHtml } from '@/lib/security/sanitize';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { INVERTER, PV_STRING } from '../fixtures/canvas/records';
import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `cxs${Date.now().toString(36)}`;

const text = (t: string, marks?: unknown[]) => ({ type: 'text', text: t, ...(marks ? { marks } : {}) });
const link = (href: string) => ({ type: 'link', attrs: { href, onclick: 'steal()' } });

/** A projection no store path would write: every way a stored document could carry script. */
const HOSTILE_DOC = {
    type: 'doc',
    content: [
        { type: 'paragraph', attrs: { onmouseover: 'steal()' }, content: [text('js link', [link('javascript:alert(1)')]), text(' data link', [link('data:text/html;base64,PHNjcmlwdD4=')]), text(' vb link', [link('vbscript:msgbox(1)')])] },
        { type: 'script', content: [text('evil body()')] },
        { type: 'heading', attrs: { level: 1, id: '"><script>alert(2)</script>', onclick: 'steal()' }, content: [text('<img src=x onerror=alert(3)>')] },
        { type: 'rawHtml', attrs: { html: '<iframe src="https://evil.test"></iframe>' } },
        { type: 'image', attrs: { attachmentId: 'cmnotthepagesown00000001', src: 'https://evil.test/x.png', onerror: 'alert(4)' } },
        { type: 'codeBlock', content: [text('</code><script>alert(5)</script>')] },
        { type: 'paragraph', content: [text('[click](javascript:alert(6))')] },
    ],
};
const HOSTILE_TEXT = '<script>alert(7)</script>\n[click](javascript:alert(8))\n<img src=x onerror=alert(9)>';

/** What no exported Markdown may hold as live syntax. */
function assertMarkdownInert(md: string) {
    // Outside a code fence, which is literal text.
    const prose = md.replace(/```[\s\S]*?```/g, '');
    // A live link: an unescaped Markdown link or autolink whose target is a script or data URI.
    expect(prose).not.toMatch(/(?<!\\)\]\(\s*(javascript|data|vbscript):/i);
    expect(prose).not.toMatch(/(?<!\\)<\s*(javascript|data|vbscript):/i);
    // Raw HTML passes through Markdown renderers: every angle bracket is escaped.
    expect(prose).not.toMatch(/(?<!\\)<\s*\/?\s*(script|img|iframe)/i);
}

/** What no exported HTML may hold: the sanitiser's own output, so sanitising it again changes nothing. */
function assertHtmlSanitised(html: string) {
    expect(html).not.toMatch(/<\s*(script|iframe|object|embed)/i);
    // Only inside a tag: escaped text such as `&lt;img onerror=…&gt;` is a text node.
    expect(html).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/<[^>]*\s(href|src)\s*=\s*["']?\s*(javascript|data|vbscript):/i);
    expect(sanitizeRichTextHtml(html)).toBe(html);
}

describeFn('collaborative content is sanitised before every export (H4)', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let olive: RequestContext;
    let vic: RequestContext;

    async function person(role: 'OWNER' | 'VIEWER', name: string): Promise<RequestContext> {
        const u = await prisma.user.create({ data: { email: `${name}-${TAG}@example.test`, name } });
        await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
        return makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-${name}` });
    }

    /** Plant a stored projection, as no store path would, through the encrypting client. */
    const plant = (pageId: string, data: { contentJson: string; plainText: string }) =>
        runInTenantContext(olive, (db) => db.pageContent.updateMany({ where: { pageId }, data: { ...data, stateBytes: 1 } }));
    const plantVersion = (pageId: string, contentJson: string, schemaRevision: number) =>
        runInTenantContext(olive, (db) =>
            db.pageVersion.create({ data: { tenantId, pageId, number: 1, origin: 'AUTOMATIC', contentJson, schemaRevision, contributorIds: [] } }),
        );

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        olive = await person('OWNER', 'olive');
        vic = await person('VIEWER', 'vic');
    });

    afterAll(async () => {
        await resetDatabase(prisma);
    });

    it("a text page: the Markdown export, the print view, and the current and a version's reads", async () => {
        const page = await createPage(olive, { projectId: null, title: '<script>alert(0)</script> Notes' });
        await plant(page.id, { contentJson: JSON.stringify(HOSTILE_DOC), plainText: HOSTILE_TEXT });
        const version = await plantVersion(page.id, JSON.stringify(HOSTILE_DOC), 3);

        const md = await exportPageMarkdown(vic, page.id);
        assertMarkdownInert(md.body);
        expect(md.filename).not.toMatch(/[<>]/);
        // The words survive as text.
        expect(md.body).toContain('js link');

        const printed = await printPage(vic, page.id);
        assertHtmlSanitised(printed.html);
        expect(printed.html).toContain('js link');

        for (const read of [await getPageVersionContent(vic, page.id, 'current'), await getPageVersionContent(vic, page.id, version.id)]) {
            assertMarkdownInert(read.markdown);
            assertHtmlSanitised(read.html);
        }
    });

    it('a canvas: its Markdown and print view are its texts, inert', async () => {
        const canvas = await createPage(olive, { projectId: null, title: 'Board', kind: 'CANVAS' });
        await plant(canvas.id, { contentJson: JSON.stringify({ revision: 1, schema: null, records: [] }), plainText: HOSTILE_TEXT });
        assertMarkdownInert((await exportPageMarkdown(vic, canvas.id)).body);
        const printed = await printPage(vic, canvas.id);
        assertHtmlSanitised(printed.html);
        expect(printed.html).toContain('alert(7)');
        const current = await getPageVersionContent(vic, canvas.id, 'current');
        assertMarkdownInert(current.markdown);
        assertHtmlSanitised(current.html);
    });

    it("an electrical design canvas's print view and pack take no record from a projection the canvas schema refuses", async () => {
        await setElectricalDesignSettings(olive, { enabled: true });
        try {
            const canvas = await createPage(olive, { projectId: null, title: 'Design', kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' });
            const forged = { ...INVERTER, props: { ...INVERTER.props, designation: 'INV1', onclick: 'steal()' } };
            await plant(canvas.id, { contentJson: JSON.stringify({ revision: 10, schema: null, records: [PV_STRING, forged] }), plainText: 'PV1\nINV1' });
            const printed = await printPage(vic, canvas.id);
            expect(printed.electrical?.records).toEqual([]);
            const pack = await printPage(vic, canvas.id, { pack: true });
            expect(pack.electrical?.records).toEqual([]);
            expect(JSON.stringify(pack.electrical)).not.toContain('steal()');
        } finally {
            await setElectricalDesignSettings(olive, { enabled: false });
        }
    });
});
