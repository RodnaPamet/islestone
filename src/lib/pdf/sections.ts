/**
 * Reusable PDF section helpers: section titles, summary metric blocks,
 * key-value pairs and paragraph text.
 *
 * Copied from inflect-compliance `src/lib/pdf/sections.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and adapted
 * (`PROVENANCE.md`): E12's font in place of Helvetica, every write tagged
 * under the structure parent the caller passes (a heading `H2`, the rest
 * `P`), and `ensureSpace` exported. Every string is drawn as text: nothing
 * here reads markup.
 */
import type { SummaryMetric } from './types';
import { BRAND, MARGINS, CONTENT_WIDTH } from './pdfKitFactory';
import { SAFE_BOTTOM_Y } from './layout';
import { FONT } from './fonts';

/** Where a write's structure element goes (the document's root element). */
export type StructParent = PDFKit.PDFStructureElement;

/**
 * Section title — bold heading with purple underline.
 */
export function addSectionTitle(doc: PDFKit.PDFDocument, title: string, structParent?: StructParent, structType = 'H2'): void {
    ensureSpace(doc, 40);
    const y = doc.y;

    doc.fontSize(14).fillColor(BRAND.navy).font(FONT.bold)
        .text(title, MARGINS.left, y, { width: CONTENT_WIDTH, structParent, structType });

    const lineY = doc.y + 4;
    doc.moveTo(MARGINS.left, lineY).lineTo(MARGINS.left + 60, lineY)
        .strokeColor(BRAND.purple).lineWidth(2).stroke();

    doc.font(FONT.body);
    doc.y = lineY + 12;
}

/**
 * Summary metrics row — coloured stat boxes.
 */
export function addSummaryMetrics(doc: PDFKit.PDFDocument, metrics: SummaryMetric[], structParent?: StructParent): void {
    ensureSpace(doc, 60);

    const boxCount = metrics.length;
    const gap = 8;
    const boxWidth = (CONTENT_WIDTH - gap * (boxCount - 1)) / boxCount;
    const y = doc.y;

    for (let i = 0; i < boxCount; i++) {
        const m = metrics[i];
        const x = MARGINS.left + i * (boxWidth + gap);

        // Box background
        doc.roundedRect(x, y, boxWidth, 44, 4).fill(BRAND.lightGray);

        // Value
        doc.fontSize(16).fillColor(BRAND.navy).font(FONT.bold)
            .text(String(m.value), x + 8, y + 6, { width: boxWidth - 16, align: 'center', structParent });

        // Label
        doc.fontSize(7).fillColor(BRAND.slate).font(FONT.body)
            .text(m.label, x + 4, y + 28, { width: boxWidth - 8, align: 'center', structParent });
    }

    doc.font(FONT.body);
    doc.y = y + 56;
}

/**
 * Key-value block (e.g. metadata details).
 */
export function addKeyValueBlock(doc: PDFKit.PDFDocument, pairs: [string, string][], structParent?: StructParent): void {
    ensureSpace(doc, Math.min(pairs.length * 16 + 10, 120));

    for (const [key, value] of pairs) {
        ensureSpace(doc, 16);
        doc.fontSize(9).fillColor(BRAND.slate).font(FONT.bold)
            .text(`${key}: `, MARGINS.left, doc.y, { width: CONTENT_WIDTH, continued: true, structParent });
        doc.font(FONT.body).fillColor(BRAND.navy)
            .text(value);
    }

    doc.y += 8;
}

/**
 * Body paragraph.
 */
export function addParagraph(doc: PDFKit.PDFDocument, text: string, structParent?: StructParent): void {
    ensureSpace(doc, 30);
    doc.fontSize(9).fillColor(BRAND.navy).font(FONT.body)
        .text(text, MARGINS.left, doc.y, { width: CONTENT_WIDTH, lineGap: 3, structParent });
    doc.y += 8;
}

/**
 * Spacer — adds vertical space.
 */
export function addSpacer(doc: PDFKit.PDFDocument, height: number = 16): void {
    doc.y += height;
}

/** A new page when fewer than `requiredPt` points are left above the safe zone. */
export function ensureSpace(doc: PDFKit.PDFDocument, requiredPt: number): void {
    if (doc.y + requiredPt > SAFE_BOTTOM_Y) {
        doc.addPage();
        doc.y = MARGINS.top + 20;
    }
}
