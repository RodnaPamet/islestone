/**
 * PDF layout helpers: every page's footer.
 *
 * Copied from inflect-compliance `src/lib/pdf/layout.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and adapted
 * (`PROVENANCE.md`): the cover page, metadata page, header and watermark are
 * gone (a checklist record's PDF opens on its own header block); the footer
 * says "page n of m" and the content hash, whole, on every page, from labels
 * the caller passes (the catalogue's, read in the worker); it is drawn as a
 * pagination artifact of the tagged PDF and in E12's font. The
 * `STAMP_TEXT_HEIGHT` rule and its reason are inflect's, unchanged.
 */
import { BRAND, MARGINS, PAGE_WIDTH, PAGE_HEIGHT, CONTENT_WIDTH } from './pdfKitFactory';
import { FONT } from './fonts';

/**
 * Fixed text-cell height (pt) passed to every `text()` call inside
 * the footer stamping pass.
 *
 * Why this is load-bearing — root cause of the trailing-blank-page bug:
 *
 *   PDFKit's `text(str, x, y, opts)` auto-paginates if after writing
 *   the text cursor (`doc.y`) crosses the bottom margin. The footer
 *   renders at `y = PAGE_HEIGHT - 30 = 811.89`, which is ALREADY
 *   below the bottom margin (`PAGE_HEIGHT - MARGINS.bottom = 791.89`).
 *   A single text write there ends with the cursor past the margin;
 *   the SECOND text write (page number) then triggers auto-paginate
 *   and silently appends a blank page. With N real pages, the
 *   stamping loop appends N blank pages.
 *
 *   `lineBreak: false` (the prior workaround) ONLY suppresses
 *   word-wrap. `doc.save() / doc.restore()` only preserves the
 *   graphics state, NOT the text cursor. Setting `doc.y` between
 *   writes is too late — auto-paginate has already fired.
 *
 *   The supported way to bypass pdfkit's pagination check is to
 *   pass `height:` on the text options. PDFKit treats the write as
 *   bounded and skips the post-write cursor check.
 */
const STAMP_TEXT_HEIGHT = 12;

export interface FooterLabels {
    /** "Page 3 of 12". */
    page: (pageNum: number, totalPages: number) => string;
    /** The line on the left: the content hash's label and the hash itself. */
    left: string;
}

// ─── Page Footer ───

export function addFooter(doc: PDFKit.PDFDocument, labels: FooterLabels, pageNum: number, totalPages: number): void {
    const y = PAGE_HEIGHT - 30;
    doc.save();
    // A footer is a pagination artifact, never read as the page's content.
    doc.markContent('Artifact', { type: 'Pagination' });

    // Top line
    doc.moveTo(MARGINS.left, y - 6).lineTo(PAGE_WIDTH - MARGINS.right, y - 6)
        .strokeColor(BRAND.medGray).lineWidth(0.5).stroke();

    // Left: the content hash. `height` short-circuits pdfkit's
    // auto-pagination (see STAMP_TEXT_HEIGHT comment above).
    doc.font(FONT.body).fontSize(6.5).fillColor(BRAND.slate)
        .text(labels.left, MARGINS.left, y, { width: CONTENT_WIDTH - 90, lineBreak: false, height: STAMP_TEXT_HEIGHT });

    // Right: page number — second write on the same line; without
    // `height` this is the call that historically triggered the
    // trailing-blank-page cascade.
    doc.fontSize(7).text(labels.page(pageNum, totalPages), PAGE_WIDTH - MARGINS.right - 80, y, { width: 80, align: 'right', lineBreak: false, height: STAMP_TEXT_HEIGHT });

    doc.endMarkedContent();
    doc.restore();
}

// ─── Wire footers to all pages ───

/**
 * Stamp the footer onto every buffered page: "page n of m" counts every
 * page, the first included (the document has no cover).
 *
 * Total-page count comes from `doc.bufferedPageRange().count`. The
 * caller must NOT mutate the document after invoking this function
 * (subsequent writes wouldn't be reflected in the stamped footers).
 * With `height:` on every text write inside `addFooter`, the loop is
 * idempotent w.r.t. the page count.
 */
export function applyFooters(doc: PDFKit.PDFDocument, labels: FooterLabels): void {
    const pages = doc.bufferedPageRange();
    for (let i = pages.start; i < pages.start + pages.count; i++) {
        doc.switchToPage(i);
        addFooter(doc, labels, i - pages.start + 1, pages.count);
    }
}

// ─── Safe zone: Y beyond which we should page-break ───

export const SAFE_BOTTOM_Y = PAGE_HEIGHT - MARGINS.bottom - 20;
