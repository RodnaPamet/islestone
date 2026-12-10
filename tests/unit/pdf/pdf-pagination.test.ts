/**
 * Regression guards for the PDF pagination and numbering fix.
 *
 * Copied from inflect-compliance `tests/unit/pdf-pagination.test.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and adapted
 * (`PROVENANCE.md`): Islestone's footer (`applyFooters`) numbers every page
 * (a checklist record's PDF has no cover), and the documents are made by
 * `createPdfDocument` with E12's font, so no standard font is loaded.
 *
 * The bug it guards: a footer written below the bottom margin left PDFKit's
 * cursor past it, and the next write auto-paginated, so stamping N pages
 * appended N blank ones. `height:` on every footer write is the fix.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- probes PDFKit's text and page switching. */
import { applyFooters, type FooterLabels } from '@/lib/pdf/layout';
import { createPdfDocument } from '@/lib/pdf/pdfKitFactory';

const LABELS: FooterLabels = { page: (n, m) => `Page ${n} of ${m}`, left: 'Content hash abc' };

function buildDoc(pages: number): PDFKit.PDFDocument {
    const doc = createPdfDocument({ workspaceName: 'Test', title: 'Test', generatedAt: new Date('2026-01-01T00:00:00Z').toISOString(), lang: 'en' });
    doc.on('data', () => {});
    doc.fontSize(20).text('First', 50, 100);
    for (let i = 1; i < pages; i++) {
        doc.addPage();
        doc.fontSize(14).text(`Content page ${i}`, 50, 100);
    }
    return doc;
}

function countPageMarkers(doc: PDFKit.PDFDocument): Promise<number> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        doc.on('data', (c: Buffer) => chunks.push(c));
        doc.on('end', () => {
            const ms = Buffer.concat(chunks).toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? [];
            resolve(ms.length);
        });
        doc.on('error', reject);
        doc.end();
    });
}

describe('PDF pagination — applyFooters', () => {
    it.each([1, 3, 10])('a %i-page document stays that long', async (pages) => {
        const doc = buildDoc(pages);
        applyFooters(doc, LABELS);
        expect(await countPageMarkers(doc)).toBe(pages);
    });

    it('count is stable under repeated invocation (idempotent stamp)', async () => {
        const doc = buildDoc(3);
        applyFooters(doc, LABELS);
        applyFooters(doc, LABELS);
        expect(await countPageMarkers(doc)).toBe(3);
    });

    it('runs cleanly with a whole SHA-256 in the footer (a long line)', async () => {
        const doc = buildDoc(5);
        applyFooters(doc, { ...LABELS, left: `Content hash ${'a'.repeat(64)}` });
        expect(await countPageMarkers(doc)).toBe(5);
    });
});

describe('PDF pagination — page numbers', () => {
    function probeFooters(pages: number): string[] {
        const doc = buildDoc(pages);
        const numbers: string[] = [];
        const originalText = doc.text.bind(doc);
        (doc as any).text = (str: string, ...rest: any[]): any => {
            if (typeof str === 'string' && /^Page \d+ of \d+$/.test(str)) numbers.push(str);
            return originalText(str, ...rest);
        };
        applyFooters(doc, LABELS);
        doc.end();
        return numbers;
    }

    it('every page is numbered from 1, with the same total', () => {
        expect(probeFooters(4)).toEqual(['Page 1 of 4', 'Page 2 of 4', 'Page 3 of 4', 'Page 4 of 4']);
    });

    it('a one-page document reads "Page 1 of 1"', () => {
        expect(probeFooters(1)).toEqual(['Page 1 of 1']);
    });
});
