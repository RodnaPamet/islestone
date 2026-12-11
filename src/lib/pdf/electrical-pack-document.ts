/**
 * An electrical design's documentation pack as a PDF (sub-phase 4.6g; owner
 * decisions 408 and 417; the 4.6 map's "Outputs (decision 408)" and plan item
 * 7; `docs/electrical.md`, "The documentation pack and its PDF").
 *
 * Draws a model the caller has read and resolved (the pack of the stored
 * projection, `electricalPackOf`; the work items' keys and titles as the
 * requester may read them; the page's files) onto a document from
 * `createPdfDocument`, in the order the pack's print view shows it:
 *
 *   the header and the two notices (the pack's own, saying what it is
 *   arranged after and that it is not a declaration of conformity, and the
 *   checks' notice of decision 407); the title block; the system data; the
 *   single-line diagram on a page of its own (`drawElectricalDrawing`), its
 *   underlays drawn behind it from their checked preview copies and listed
 *   under it, each one not drawn named with why (owner decision 593); the
 *   string table (in two parts, to fit a portrait page) with its
 *   commissioning columns left to fill in; conversion and storage; the
 *   protective devices; earthing and bonding with the protective earth
 *   conductors; the grid connection and metering; the equipment list (4.6d's
 *   bill of materials); the datasheets (the page's files); and what the pack
 *   does not hold. Then every page's footer: page n of m and the stored
 *   drawing's SHA-256.
 *
 * No check result is drawn (4.6d's rule 13: no check is presented as a
 * verification). **Every string is drawn as text** (`pdfText`), never read
 * as markup. The words are the catalogue's (`electrical.*`, read in the
 * worker through `catalogueTranslator`), worded by the same functions as the
 * side panel, the CSV and the print view (`table-words.ts`).
 *
 * Written fresh for Islestone, over the helpers copied from inflect-compliance.
 */
import type { CanvasRecord } from '@/lib/canvas/schema';
import { deviceRow, PACK_DEVICE_COLUMNS, systemDataLines, underlayRow, underlaysNotDrawn, PACK_UNDERLAY_COLUMNS } from '@/components/canvas/electrical/pack-words';
import { billOfMaterialsWords, cableText, formatTableNumber, stringTableWords, type ElectricalTranslator } from '@/components/canvas/electrical/table-words';
import { PACK_DEVICE_SECTION_IDS, type ElectricalPack, type PackDeviceSection, type PackUnderlayLine } from '@/lib/electrical/pack';
import { TITLE_BLOCK_FIELDS } from '@/lib/electrical/spec';
import { BILL_OF_MATERIALS_COLUMNS, billOfMaterialsExport, STRING_TABLE_COLUMNS, stringTableExport, type StringTableColumn } from '@/lib/electrical/tables';
import type { ExportCell } from '@/lib/time/export';

import { pdfBytes, pdfText } from './checklist-record-document';
import { drawElectricalDrawing, type DrawingItemRef, type DrawingUnderlayImage } from './electrical-drawing';
import { FONT } from './fonts';
import { applyFooters, SAFE_BOTTOM_Y } from './layout';
import { BRAND, CONTENT_WIDTH, MARGINS } from './pdfKitFactory';
import { addSpacer, ensureSpace, type StructParent } from './sections';
import { renderTable } from './table';
import type { TableColumn } from './types';

/** A file on the canvas's page, as the pack lists it. */
export interface PackDatasheet {
    name: string;
    bytes: number;
    /** Its SHA-256 once its check has hashed it. */
    sha256: string | null;
    state: 'available' | 'checking' | 'held';
}

export interface ElectricalPackPdfModel {
    workspaceName: string;
    pageTitle: string;
    /** When the drawing was last stored, in the workspace calendar's zone; `null` when never. */
    savedAt: string | null;
    /** When the PDF was made, likewise. */
    madeAt: string;
    /** The stored projection's SHA-256 (the footer's). */
    contentHash: string;
    pack: ElectricalPack;
    records: readonly CanvasRecord[];
    /** The work items the drawing names, as the requester may read them (absent: no access). */
    items: ReadonlyMap<string, { key: string; title: string }>;
    datasheets: readonly PackDatasheet[];
    /** The page's files the read did not list (more than it reads). */
    datasheetsNotListed: number;
    /** The drawing's underlays, each drawn or named with why not (decision 593; `planPackUnderlays`, then the render's reads). */
    underlays: readonly PackUnderlayLine[];
    /** The pictures of the underlays drawn, by image shape id, re-encoded from their checked preview copies. */
    underlayImages: ReadonlyMap<string, DrawingUnderlayImage>;
}

const line = (raw: string | null | undefined, max = 500): string => pdfText(raw, max).replace(/\n+/g, ' ');

function heading(doc: PDFKit.PDFDocument, text: string, root: StructParent, type: 'H1' | 'H2' | 'H3', size: number): void {
    ensureSpace(doc, size * 3);
    doc.font(FONT.bold).fontSize(size).fillColor(BRAND.navy).text(text, MARGINS.left, doc.y, { width: CONTENT_WIDTH, structParent: root, structType: type });
    doc.font(FONT.body);
    doc.y += 4;
}

function paragraph(doc: PDFKit.PDFDocument, text: string, root: StructParent, opts: { size?: number; colour?: string; bold?: boolean } = {}): void {
    const size = opts.size ?? 9;
    ensureSpace(doc, size * 2.4);
    doc.font(opts.bold ? FONT.bold : FONT.body)
        .fontSize(size)
        .fillColor(opts.colour ?? BRAND.navy)
        .text(text, MARGINS.left, doc.y, { width: CONTENT_WIDTH, lineGap: 2, structParent: root, structType: 'P' });
    doc.font(FONT.body);
    doc.y += 3;
}

function pairs(doc: PDFKit.PDFDocument, rows: ReadonlyArray<[string, string]>, root: StructParent): void {
    for (const [key, value] of rows) {
        ensureSpace(doc, 16);
        doc.font(FONT.bold).fontSize(9).fillColor(BRAND.slate).text(`${key}: `, MARGINS.left, doc.y, { width: CONTENT_WIDTH, continued: true, structParent: root, structType: 'P' });
        doc.font(FONT.body).fillColor(BRAND.navy).text(value);
    }
    doc.y += 6;
}

function notice(doc: PDFKit.PDFDocument, text: string, root: StructParent): void {
    ensureSpace(doc, 48);
    const y = doc.y;
    doc.font(FONT.body).fontSize(8.5);
    const h = doc.heightOfString(text, { width: CONTENT_WIDTH - 16, lineGap: 2 }) + 12;
    doc.save();
    doc.markContent('Artifact');
    doc.rect(MARGINS.left, y, CONTENT_WIDTH, h).fillAndStroke(BRAND.lightGray, BRAND.medGray);
    doc.endMarkedContent();
    doc.restore();
    doc.fillColor(BRAND.navy).text(text, MARGINS.left + 8, y + 6, { width: CONTENT_WIDTH - 16, lineGap: 2, structParent: root, structType: 'P' });
    doc.y = y + h + 8;
    doc.x = MARGINS.left;
}

function cellText(cell: ExportCell): string {
    if (cell.kind === 'empty') return '';
    if (cell.kind === 'number') return formatTableNumber(cell.value);
    return line(cell.value);
}

function table(doc: PDFKit.PDFDocument, headers: readonly string[], rows: ReadonlyArray<readonly string[]>, weights: readonly number[], root: StructParent, fontSize = 7.5): void {
    const total = weights.reduce((a, b) => a + b, 0);
    const columns: TableColumn[] = headers.map((header, i) => ({ key: `c${i}`, header, width: (CONTENT_WIDTH * weights[i]!) / total }));
    // An empty cell is drawn empty, never as a dash: the commissioning columns are there to be written in.
    const data = rows.map((r) => Object.fromEntries(r.map((v, i) => [`c${i}`, v === '' ? ' ' : v])));
    doc.y = renderTable(doc, columns, data, { fontSize, rowPadding: 4 }, undefined, root);
    doc.x = MARGINS.left;
    addSpacer(doc, 10);
}

const STRINGS_FIRST: readonly StringTableColumn[] = ['designation', 'inputs', 'module', 'modulesInSeries', 'stringsInParallel', 'azimuthDeg', 'tiltDeg', 'layouts', 'placedModules'];
const STRINGS_SECOND: readonly StringTableColumn[] = ['designation', 'vocMaxV', 'vmpHotV', 'vmpColdV', 'iscA', 'fuses', 'cables', 'measuredVocV', 'measuredIscA', 'insulationResistanceMohm'];
const STRINGS_FIRST_WEIGHTS = [1, 1.5, 1.4, 0.9, 0.9, 0.9, 0.6, 1.4, 0.9];
const STRINGS_SECOND_WEIGHTS = [1, 0.9, 0.9, 0.9, 0.6, 1.1, 1.6, 1.1, 1.1, 1.2];

function deviceSection(doc: PDFKit.PDFDocument, t: ElectricalTranslator, section: PackDeviceSection, pack: ElectricalPack, root: StructParent): void {
    heading(doc, t(`pack.sections.${section}`), root, 'H2', 13);
    const devices = pack.devices[section];
    if (devices.length === 0) paragraph(doc, t('pack.devices.empty'), root, { size: 8.5, colour: BRAND.slate });
    else
        table(
            doc,
            PACK_DEVICE_COLUMNS.map((c) => t(`pack.devices.columns.${c}`)),
            devices.map((d) => deviceRow(t, d).map((v, i) => line(v, i === 4 ? 1500 : 500))),
            [1, 1.3, 1.5, 1.1, 3.4],
            root,
        );
    if (section === 'earthing') {
        heading(doc, t('pack.earthingConductors.heading'), root, 'H3', 11);
        if (pack.earthingConductors.length === 0) paragraph(doc, t('pack.earthingConductors.empty'), root, { size: 8.5, colour: BRAND.slate });
        else table(doc, [t('pack.earthingConductors.columns.designation'), t('pack.earthingConductors.columns.cable')], pack.earthingConductors.map((c) => [line(c.designation), line(cableText(t, c))]), [1, 4], root);
    }
}

/**
 * Draw the whole pack onto `doc` and stamp every page's footer. The caller
 * then ends the document (`writePdfToFile`); nothing may be drawn after this.
 */
export function drawElectricalPackPdf(doc: PDFKit.PDFDocument, model: ElectricalPackPdfModel, t: ElectricalTranslator): void {
    const root = doc.struct('Document');
    doc.addStructure(root);
    const { pack } = model;

    // ─── Header and notices ───
    doc.y = MARGINS.top;
    heading(doc, line(model.pageTitle, 300), root, 'H1', 18);
    paragraph(doc, t('pack.heading'), root, { size: 10, colour: BRAND.slate });
    addSpacer(doc, 4);
    pairs(
        doc,
        [
            [t('pack.workspace'), line(model.workspaceName)],
            [t('pack.savedAt'), model.savedAt ?? t('pack.notSaved')],
            [t('pack.madeAt'), model.madeAt],
        ],
        root,
    );
    notice(doc, t('pack.notice'), root);
    notice(doc, t('checks.notice'), root);

    // ─── Title block ───
    heading(doc, t('titleBlock.heading'), root, 'H2', 13);
    if (pack.tables.titleBlock) pairs(doc, TITLE_BLOCK_FIELDS.map((f): [string, string] => [t(`titleBlock.${f}`), line(pack.tables.titleBlock?.[f] ?? '')]), root);
    else paragraph(doc, t('tables.printView.noTitleBlock'), root, { size: 8.5, colour: BRAND.slate });

    // ─── System data ───
    heading(doc, t('pack.sections.system'), root, 'H2', 13);
    pairs(doc, systemDataLines(t, pack).map(([k, v]): [string, string] => [k, line(v, 2000)]), root);

    // ─── The single-line diagram, on a page of its own ───
    doc.addPage();
    doc.y = MARGINS.top;
    heading(doc, t('tables.printView.drawing'), root, 'H2', 13);
    const itemRef = (id: string): DrawingItemRef => model.items.get(id) ?? null;
    const top = doc.y + 4;
    const area = { x: MARGINS.left, y: top, width: CONTENT_WIDTH, height: SAFE_BOTTOM_Y - top - 24 };
    let drawn: { height: number; scale: number } | null = null;
    root.add(
        doc.struct('Figure', { alt: t('pack.drawing.alt') }, () => {
            drawn = drawElectricalDrawing(doc, { records: model.records, itemRef, words: drawingWords(t), underlays: model.underlayImages }, area);
        }),
    );
    const placed = drawn as { height: number; scale: number } | null;
    doc.y = top + (placed ? placed.height : 0) + 8;
    doc.x = MARGINS.left;
    if (!placed) paragraph(doc, t('pack.drawing.empty'), root, { size: 8.5, colour: BRAND.slate });
    else paragraph(doc, t('pack.drawing.scale', { percent: Math.max(1, Math.round(placed.scale * 100)) }), root, { size: 7.5, colour: BRAND.slate });
    if (model.underlays.length > 0) {
        heading(doc, t('pack.underlays.heading'), root, 'H3', 11);
        paragraph(doc, t('pack.underlays.intro'), root, { size: 8, colour: BRAND.slate });
        table(
            doc,
            [...PACK_UNDERLAY_COLUMNS.map((c) => t(`pack.underlays.columns.${c}`)), t('pack.datasheets.columns.sha256')],
            model.underlays.map((l, i) => {
                const [n, name, state] = underlayRow(t, i, l);
                return [n!, line(name, 300), state!, l.sha256 ?? ''];
            }),
            [0.4, 2.2, 2.2, 3.2],
            root,
            7,
        );
    }

    // ─── String table ───
    doc.addPage();
    doc.y = MARGINS.top;
    heading(doc, t('tables.strings.heading'), root, 'H2', 13);
    const strings = stringTableExport(pack.tables.stringTable, stringTableWords(t), { spreadsheet: false });
    if (strings.rows.length === 0) paragraph(doc, t('tables.strings.empty'), root, { size: 8.5, colour: BRAND.slate });
    else {
        const index = (c: StringTableColumn) => STRING_TABLE_COLUMNS.indexOf(c);
        for (const [cols, weights] of [
            [STRINGS_FIRST, STRINGS_FIRST_WEIGHTS],
            [STRINGS_SECOND, STRINGS_SECOND_WEIGHTS],
        ] as const) {
            table(
                doc,
                cols.map((c) => strings.header[index(c)]!),
                strings.rows.map((row) => cols.map((c) => cellText(row[index(c)]!))),
                weights,
                root,
                7,
            );
        }
    }

    // ─── Devices ───
    for (const section of PACK_DEVICE_SECTION_IDS) deviceSection(doc, t, section, pack, root);

    // ─── Equipment list ───
    heading(doc, t('pack.sections.equipment'), root, 'H2', 13);
    if (pack.tables.billOfMaterials.conductorMarginPct > 0) {
        paragraph(doc, t('tables.bill.marginApplied', { margin: formatTableNumber(pack.tables.billOfMaterials.conductorMarginPct) }), root, { size: 8, colour: BRAND.slate });
    }
    const bill = billOfMaterialsExport(pack.tables.billOfMaterials, billOfMaterialsWords(t), { spreadsheet: false });
    if (bill.rows.length === 0) paragraph(doc, t('tables.bill.empty'), root, { size: 8.5, colour: BRAND.slate });
    else table(doc, BILL_OF_MATERIALS_COLUMNS.map((_, i) => bill.header[i]!), bill.rows.map((row) => row.map(cellText)), [1.4, 2.6, 0.8, 0.6, 0.9, 1.8], root);

    // ─── Datasheets ───
    heading(doc, t('pack.sections.datasheets'), root, 'H2', 13);
    paragraph(doc, t('pack.datasheets.intro'), root, { size: 8, colour: BRAND.slate });
    if (model.datasheets.length === 0) paragraph(doc, t('pack.datasheets.empty'), root, { size: 8.5, colour: BRAND.slate });
    else
        table(
            doc,
            [t('pack.datasheets.columns.name'), t('pack.datasheets.columns.size'), t('pack.datasheets.columns.state'), t('pack.datasheets.columns.sha256')],
            model.datasheets.map((d) => [line(d.name, 300), pdfBytes(d.bytes), t(`pack.datasheets.state.${d.state}`), d.sha256 ?? '']),
            [2.4, 0.8, 0.9, 3.2],
            root,
            7,
        );
    if (model.datasheetsNotListed > 0) paragraph(doc, t('pack.datasheets.more', { count: model.datasheetsNotListed }), root, { size: 8, colour: BRAND.slate });

    // ─── What the pack does not hold ───
    heading(doc, t('pack.sections.missing'), root, 'H2', 13);
    for (const key of ['mechanical', 'operation', 'tests', 'datasheets'] as const) paragraph(doc, `• ${t(`pack.missing.${key}`)}`, root, { size: 8.5 });
    const notDrawn = underlaysNotDrawn(model.underlays);
    if (notDrawn > 0) paragraph(doc, `• ${t('pack.missing.underlays', { count: notDrawn })}`, root, { size: 8.5 });

    root.end();
    applyFooters(doc, {
        left: t('pack.footer', { hash: model.contentHash }),
        page: (page, pages) => t('pack.page', { page, pages }),
    });
}

/** The drawing's words (its title block's field names, "No access", an array layout's facing and "Not to scale"). */
export function drawingWords(t: ElectricalTranslator) {
    return {
        noAccess: t('pack.drawing.noAccess'),
        notToScale: t('layout.notToScale'),
        titleBlock: Object.fromEntries(TITLE_BLOCK_FIELDS.map((f) => [f, t(`titleBlock.${f}`)])) as Record<(typeof TITLE_BLOCK_FIELDS)[number], string>,
        facing: (tilt: number | undefined, azimuth: number | undefined) =>
            [tilt !== undefined ? t('layout.tilt', { value: tilt }) : '', azimuth !== undefined ? t('layout.azimuth', { value: azimuth }) : ''].filter((s) => s !== '').join(', '),
    };
}
