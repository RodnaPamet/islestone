/**
 * A completed checklist record's PDF (sub-phase 4.5c; docs/porting/maps/4.5.md,
 * "The PDF"; owner decision 474; ADR 0018).
 *
 * Draws a model the caller has already read and resolved (names, dates in the
 * workspace calendar's zone, item keys, evidence) onto a document from
 * `createPdfDocument`: the header block, then each section with its sign-off
 * and each check with its result, remark, recorder, work item and evidence,
 * then "Removed in later versions", then every page's footer (page n of m
 * and the record's content hash). One link leaves the document: the record's
 * own page, on the first page.
 *
 * **Every string is drawn as text.** Nothing here reads markup, Markdown or
 * HTML; a stored string is drawn after `pdfText` takes out control
 * characters (a line break inside a remark is kept, every other control
 * character is dropped), so planted markup reads as the characters it is
 * (`tests/unit/checklists/pdf-text-only.test.ts`).
 *
 * The labels are the catalogue's (`messages/en.json`, `checklists.pdf.*`),
 * passed in by the caller; the document's language is theirs.
 *
 * Written fresh for Islestone, over the helpers copied from inflect-compliance.
 */
import { CONTENT_WIDTH, BRAND, MARGINS } from './pdfKitFactory';
import { FONT } from './fonts';
import { applyFooters } from './layout';
import { addSpacer, ensureSpace, type StructParent } from './sections';
import { renderTable } from './table';

// ─── The model ──────────────────────────────────────────────────────────────

export type PdfResultValue = 'PASSED' | 'FAILED' | 'NOT_APPLICABLE';
export type PdfFileState = 'PENDING' | 'CLEAN' | 'QUARANTINED' | 'UNCHECKED' | 'ALLOWED';

export interface PdfItemRef {
    /** The item's key, or null when it was deleted or is not visible to the workspace's system user. */
    key: string | null;
    title: string | null;
}

export interface PdfEvidenceFile {
    name: string;
    bytes: number;
    sha256: string | null;
    state: PdfFileState;
    /** The id of an image embedded for this file (`images`), when it is one. */
    imageId?: string | null;
    /** An image the PDF does not embed because it already holds the most it may. */
    imageOmitted?: boolean;
}

export interface PdfCheck {
    title: string;
    value: PdfResultValue;
    remark: string | null;
    recordedBy: string;
    recordedAt: string;
    workItem: (PdfItemRef & { openedHere: boolean }) | null;
    evidence: PdfEvidenceFile[];
}

export interface PdfSection {
    title: string;
    signOff: { signedBy: string; signedAt: string; resultsHash: string } | null;
    checks: PdfCheck[];
}

export interface PdfRemovedResult {
    sectionTitle: string;
    checkTitle: string;
    removedInVersionNumber: number;
    value: PdfResultValue;
    remark: string | null;
    recordedBy: string;
    recordedAt: string;
    evidence: PdfEvidenceFile[];
}

export interface ChecklistRecordPdfModel {
    workspaceName: string;
    checklistName: string;
    versionNumber: number;
    recordName: string | null;
    projectName: string;
    workItem: PdfItemRef | null;
    startedBy: string;
    startedAt: string;
    completedBy: string;
    completedAt: string;
    counts: { checks: number; passed: number; failed: number; notApplicable: number; itemsOpened: number };
    /** The record's page, absolute (`appLink`). */
    link: string;
    contentHash: string;
    sections: PdfSection[];
    removed: PdfRemovedResult[];
}

/** The catalogue's `checklists.pdf` block and the result words (`checklists.record.value`). */
export interface ChecklistRecordPdfLabels {
    heading: string;
    workspace: string;
    checklist: string;
    version: string;
    recordName: string;
    project: string;
    workItem: string;
    workItemGone: string;
    started: string;
    completed: string;
    byOn: string;
    link: string;
    counts: { checks: string; passed: string; failed: string; notApplicable: string; itemsOpened: string };
    results: string;
    sectionTitle: string;
    signOff: string;
    signedBy: string;
    resultsHash: string;
    checkTitle: string;
    remark: string;
    recordedBy: string;
    workItemOfResult: string;
    openedHere: string;
    evidence: string;
    fileLine: string;
    sha256: string;
    fileState: Record<PdfFileState, string>;
    imageNotEmbedded: string;
    removedTitle: string;
    removedIntro: string;
    removedIn: string;
    footerHash: string;
    page: string;
    value: Record<PdfResultValue, string>;
}

/** An image ready to embed: JPEG bytes and their pixel size. */
export interface PdfImage {
    data: Buffer;
    width: number;
    height: number;
}

/** At most this many images are embedded in one PDF; the rest are listed (decision 474). */
export const PDF_IMAGES_MAX = 60;
/** An embedded image's box: the page's width, at most this tall. */
const IMAGE_MAX_HEIGHT = 220;

// ─── Text ───────────────────────────────────────────────────────────────────

// C0 controls but the line feed, DEL, C1 controls, and the bidirectional
// embedding and override characters (a remark cannot reorder what follows it).
const CONTROL = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;

/** A stored string as it is drawn: control characters out, line breaks kept, never more than `max` characters. */
export function pdfText(raw: string | null | undefined, max = 4000): string {
    if (!raw) return '';
    const clean = raw.replace(/\r\n?/g, '\n').replace(CONTROL, '');
    return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** One line: line breaks made spaces as well. */
function line(raw: string | null | undefined, max = 500): string {
    return pdfText(raw, max).replace(/\n+/g, ' ');
}

/** `{name}` placeholders filled; a value is drawn as text, never read as a template. */
export function fillLabel(template: string, values: Record<string, string | number>): string {
    return template.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole));
}

/** A byte count as a reader says it ("500 B", "1.5 KB", "25.0 MB"). */
export function pdfBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

// ─── Drawing ────────────────────────────────────────────────────────────────

const VALUE_COLOUR: Record<PdfResultValue, string> = { PASSED: BRAND.green, FAILED: BRAND.red, NOT_APPLICABLE: BRAND.slate };

function heading(doc: PDFKit.PDFDocument, text: string, root: StructParent, type: 'H1' | 'H2' | 'H3', size: number): void {
    ensureSpace(doc, size * 3);
    doc.font(FONT.bold).fontSize(size).fillColor(BRAND.navy).text(text, MARGINS.left, doc.y, { width: CONTENT_WIDTH, structParent: root, structType: type });
    doc.font(FONT.body);
    doc.y += 4;
}

function paragraph(doc: PDFKit.PDFDocument, text: string, root: StructParent, opts: { size?: number; colour?: string; bold?: boolean; indent?: number } = {}): void {
    const size = opts.size ?? 9;
    ensureSpace(doc, size * 2.4);
    const indent = opts.indent ?? 0;
    doc.font(opts.bold ? FONT.bold : FONT.body)
        .fontSize(size)
        .fillColor(opts.colour ?? BRAND.navy)
        .text(text, MARGINS.left + indent, doc.y, { width: CONTENT_WIDTH - indent, lineGap: 2, structParent: root, structType: 'P' });
    doc.font(FONT.body);
}

function rule(doc: PDFKit.PDFDocument): void {
    doc.save();
    doc.markContent('Artifact');
    doc.moveTo(MARGINS.left, doc.y).lineTo(MARGINS.left + CONTENT_WIDTH, doc.y).strokeColor(BRAND.medGray).lineWidth(0.5).stroke();
    doc.endMarkedContent();
    doc.restore();
    doc.y += 6;
}

function itemLine(ref: PdfItemRef, labels: ChecklistRecordPdfLabels): string {
    return ref.key ? `${ref.key} ${line(ref.title)}`.trim() : labels.workItemGone;
}

function evidenceBlock(doc: PDFKit.PDFDocument, files: readonly PdfEvidenceFile[], images: ReadonlyMap<string, PdfImage>, labels: ChecklistRecordPdfLabels, root: StructParent, indent: number): void {
    if (files.length === 0) return;
    paragraph(doc, labels.evidence, root, { size: 8, bold: true, indent, colour: BRAND.slate });
    for (const f of files) {
        paragraph(doc, fillLabel(labels.fileLine, { name: line(f.name, 300), size: pdfBytes(f.bytes), state: labels.fileState[f.state] }), root, { size: 8, indent: indent + 8 });
        if (f.sha256) paragraph(doc, fillLabel(labels.sha256, { hash: f.sha256 }), root, { size: 6.5, indent: indent + 8, colour: BRAND.slate });
        const image = f.imageId ? images.get(f.imageId) : undefined;
        if (image) {
            ensureSpace(doc, IMAGE_MAX_HEIGHT + 10);
            const box: [number, number] = [CONTENT_WIDTH - indent - 8, IMAGE_MAX_HEIGHT];
            const height = image.height * Math.min(box[0] / image.width, box[1] / image.height);
            const y = doc.y + 2;
            // A figure with its file's name as its alternative text; the
            // closure draws the image when the element joins the tree.
            root.add(
                doc.struct('Figure', { alt: line(f.name, 300) }, () => {
                    doc.image(image.data, MARGINS.left + indent + 8, y, { fit: box });
                }),
            );
            doc.x = MARGINS.left;
            doc.y = y + height + 6;
        } else if (f.imageOmitted) {
            paragraph(doc, fillLabel(labels.imageNotEmbedded, { max: PDF_IMAGES_MAX }), root, { size: 7, indent: indent + 8, colour: BRAND.slate });
        }
    }
}

function drawHeader(doc: PDFKit.PDFDocument, model: ChecklistRecordPdfModel, labels: ChecklistRecordPdfLabels, root: StructParent): void {
    doc.y = MARGINS.top;
    heading(doc, line(model.recordName) ? `${line(model.checklistName)}: ${line(model.recordName)}` : line(model.checklistName), root, 'H1', 18);
    paragraph(doc, labels.heading, root, { size: 10, colour: BRAND.slate });
    addSpacer(doc, 6);
    const pairs: Array<[string, string]> = [
        [labels.workspace, line(model.workspaceName)],
        [labels.checklist, `${line(model.checklistName)} · ${fillLabel(labels.version, { number: model.versionNumber })}`],
    ];
    if (model.recordName) pairs.push([labels.recordName, line(model.recordName)]);
    pairs.push([labels.project, line(model.projectName)]);
    if (model.workItem) pairs.push([labels.workItem, itemLine(model.workItem, labels)]);
    pairs.push([labels.started, fillLabel(labels.byOn, { name: line(model.startedBy), when: model.startedAt })]);
    pairs.push([labels.completed, fillLabel(labels.byOn, { name: line(model.completedBy), when: model.completedAt })]);
    for (const [key, value] of pairs) {
        ensureSpace(doc, 16);
        doc.font(FONT.bold).fontSize(9).fillColor(BRAND.slate).text(`${key}: `, MARGINS.left, doc.y, { width: CONTENT_WIDTH, continued: true, structParent: root, structType: 'P' });
        doc.font(FONT.body).fillColor(BRAND.navy).text(value);
    }
    addSpacer(doc, 6);
    renderTable(
        doc,
        [
            { key: 'checks', header: labels.counts.checks, width: CONTENT_WIDTH / 5, align: 'center' },
            { key: 'passed', header: labels.counts.passed, width: CONTENT_WIDTH / 5, align: 'center' },
            { key: 'failed', header: labels.counts.failed, width: CONTENT_WIDTH / 5, align: 'center' },
            { key: 'notApplicable', header: labels.counts.notApplicable, width: CONTENT_WIDTH / 5, align: 'center' },
            { key: 'itemsOpened', header: labels.counts.itemsOpened, width: CONTENT_WIDTH / 5, align: 'center' },
        ],
        [{ ...model.counts }],
        undefined,
        undefined,
        root,
    );
    addSpacer(doc, 4);
    // The one link out of the document: the record's own page.
    root.add(
        doc.struct('Link', {}, () => {
            doc.font(FONT.body).fontSize(9).fillColor(BRAND.purple).text(labels.link, MARGINS.left, doc.y, { width: CONTENT_WIDTH, link: model.link, underline: true });
        }),
    );
    doc.fillColor(BRAND.navy);
    addSpacer(doc, 10);
}

function drawCheck(doc: PDFKit.PDFDocument, check: PdfCheck, position: number, images: ReadonlyMap<string, PdfImage>, labels: ChecklistRecordPdfLabels, root: StructParent): void {
    ensureSpace(doc, 48);
    doc.font(FONT.bold)
        .fontSize(10)
        .fillColor(BRAND.navy)
        .text(fillLabel(labels.checkTitle, { position, title: line(check.title) }), MARGINS.left, doc.y, { width: CONTENT_WIDTH - 110, structParent: root, structType: 'H3' });
    const titleBottom = doc.y;
    // The result, right of the title, as text in its colour.
    doc.font(FONT.bold).fontSize(9).fillColor(VALUE_COLOUR[check.value]);
    const valueText = labels.value[check.value];
    doc.text(valueText, MARGINS.left + CONTENT_WIDTH - 100, titleBottom - doc.heightOfString(valueText) - 2, { width: 100, align: 'right', structParent: root, structType: 'P' });
    doc.y = titleBottom + 2;
    doc.font(FONT.body).fillColor(BRAND.navy);
    paragraph(doc, fillLabel(labels.recordedBy, { name: line(check.recordedBy), when: check.recordedAt }), root, { size: 8, colour: BRAND.slate, indent: 12 });
    if (check.remark) {
        paragraph(doc, labels.remark, root, { size: 8, bold: true, indent: 12, colour: BRAND.slate });
        paragraph(doc, pdfText(check.remark), root, { size: 9, indent: 20 });
    }
    if (check.workItem) {
        const tail = check.workItem.openedHere ? ` (${labels.openedHere})` : '';
        paragraph(doc, `${labels.workItemOfResult}: ${itemLine(check.workItem, labels)}${tail}`, root, { size: 8, indent: 12 });
    }
    evidenceBlock(doc, check.evidence, images, labels, root, 12);
    addSpacer(doc, 6);
}

function drawSection(doc: PDFKit.PDFDocument, section: PdfSection, position: number, images: ReadonlyMap<string, PdfImage>, labels: ChecklistRecordPdfLabels, root: StructParent): void {
    ensureSpace(doc, 80);
    rule(doc);
    heading(doc, fillLabel(labels.sectionTitle, { position, title: line(section.title) }), root, 'H2', 13);
    if (section.signOff) {
        paragraph(doc, fillLabel(labels.signedBy, { name: line(section.signOff.signedBy), when: section.signOff.signedAt }), root, { size: 8, bold: true, colour: BRAND.navy });
        paragraph(doc, fillLabel(labels.resultsHash, { hash: section.signOff.resultsHash }), root, { size: 6.5, colour: BRAND.slate });
    }
    addSpacer(doc, 4);
    section.checks.forEach((check, i) => drawCheck(doc, check, i + 1, images, labels, root));
}

function drawRemoved(doc: PDFKit.PDFDocument, removed: readonly PdfRemovedResult[], images: ReadonlyMap<string, PdfImage>, labels: ChecklistRecordPdfLabels, root: StructParent): void {
    if (removed.length === 0) return;
    ensureSpace(doc, 80);
    rule(doc);
    heading(doc, labels.removedTitle, root, 'H2', 13);
    paragraph(doc, labels.removedIntro, root, { size: 8, colour: BRAND.slate });
    addSpacer(doc, 4);
    for (const r of removed) {
        ensureSpace(doc, 40);
        paragraph(doc, `${line(r.sectionTitle)} › ${line(r.checkTitle)}`, root, { size: 9, bold: true });
        paragraph(doc, `${labels.value[r.value]} · ${fillLabel(labels.removedIn, { number: r.removedInVersionNumber })}`, root, { size: 8, indent: 12, colour: VALUE_COLOUR[r.value] });
        paragraph(doc, fillLabel(labels.recordedBy, { name: line(r.recordedBy), when: r.recordedAt }), root, { size: 8, indent: 12, colour: BRAND.slate });
        if (r.remark) paragraph(doc, pdfText(r.remark), root, { size: 9, indent: 20 });
        evidenceBlock(doc, r.evidence, images, labels, root, 12);
        addSpacer(doc, 6);
    }
}

/**
 * Draw the whole record onto `doc` and stamp every page's footer. The caller
 * then ends the document (`writePdfToFile`); nothing may be drawn after this.
 */
export function drawChecklistRecordPdf(doc: PDFKit.PDFDocument, model: ChecklistRecordPdfModel, labels: ChecklistRecordPdfLabels, images: ReadonlyMap<string, PdfImage>): void {
    const root = doc.struct('Document');
    doc.addStructure(root);
    drawHeader(doc, model, labels, root);
    heading(doc, labels.results, root, 'H1', 14);
    model.sections.forEach((s, i) => drawSection(doc, s, i + 1, images, labels, root));
    drawRemoved(doc, model.removed, images, labels, root);
    root.end();
    applyFooters(doc, {
        left: fillLabel(labels.footerHash, { hash: model.contentHash }),
        page: (page, pages) => fillLabel(labels.page, { page, pages }),
    });
}
