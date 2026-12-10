/**
 * PDFKit document factory.
 *
 * Copied from inflect-compliance `src/lib/pdf/pdfKitFactory.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and adapted
 * (`PROVENANCE.md`): the document is made with E12's font as its default, so
 * PDFKit never loads a standard font (no Cyrillic, and its metrics read from
 * the package), the bold file is registered beside it, the PDF is tagged
 * with its language and shows its title, and the Creator is Islestone.
 * The margins, page size and colours are inflect's.
 *
 * `pdfkit` is imported only under `src/lib/pdf/` and only by modules the
 * worker reaches (`tests/guards/pdf-renderer-seam.test.ts`).
 */
import PDFDocument from 'pdfkit';

import { FONT, pdfFontFiles, type PdfFontFiles } from './fonts';
import type { DocumentMeta } from './types';

// ─── Colours ───

export const BRAND = {
    navy: '#0f172a',
    purple: '#7c3aed',
    slate: '#64748b',
    slateLight: '#94a3b8',
    white: '#ffffff',
    lightGray: '#f1f5f9',
    medGray: '#e2e8f0',
    red: '#ef4444',
    amber: '#f59e0b',
    green: '#22c55e',
} as const;

// ─── Margins ───

export const MARGINS = {
    top: 60,
    bottom: 50,
    left: 50,
    right: 50,
} as const;

export const PAGE_WIDTH = 595.28; // A4 portrait width (pt)
export const PAGE_HEIGHT = 841.89; // A4 portrait height (pt)
export const CONTENT_WIDTH = PAGE_WIDTH - MARGINS.left - MARGINS.right;

/**
 * Create a new PDFKit document: A4, the margins above, pages buffered (the
 * footer's "page n of m" is stamped once every page exists), tagged, in the
 * meta's language, E12's regular file the default font and its bold file
 * registered as `FONT.bold`.
 */
export function createPdfDocument(meta: DocumentMeta, fonts: PdfFontFiles = pdfFontFiles()): PDFKit.PDFDocument {
    const doc = new PDFDocument({
        size: 'A4',
        margins: { ...MARGINS },
        bufferPages: true, // enables page counting for footers
        // The default font is E12's regular file, so no standard font is
        // ever loaded (the constructor otherwise opens Helvetica).
        font: fonts.regular,
        tagged: true,
        lang: meta.lang,
        displayTitle: true,
        pdfVersion: '1.7',
        info: {
            Title: meta.title,
            Author: meta.workspaceName,
            Subject: meta.subject || meta.title,
            Creator: 'Islestone',
            Producer: 'PDFKit',
            CreationDate: new Date(meta.generatedAt),
        },
    });
    doc.registerFont(FONT.body, fonts.regular);
    doc.registerFont(FONT.bold, fonts.bold);
    doc.font(FONT.body);
    return doc;
}
