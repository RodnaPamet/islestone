/**
 * The documentation pack and its PDF (sub-phase 4.6g; owner decisions 408 and
 * 417; `src/lib/electrical/pack.ts`, `src/lib/pdf/electrical-pack-document.ts`,
 * `src/lib/pdf/electrical-drawing.ts`, `src/lib/i18n/catalogue-format.ts`).
 *
 *   - the pack reads the drawing's records alone: the system data as sums of
 *     the values typed (partial when a symbol lacks one), each section's
 *     devices by designation with their values, the protective earth
 *     conductors, the underlays with the files their assets name;
 *   - which underlays are drawn (owner decision 593): only one whose file is
 *     available with a checked preview copy, within the PDF's limit; every
 *     other one named with why; what the PDF records of them, and when that
 *     record makes it stale;
 *   - the catalogue's messages are formatted in the worker as next-intl
 *     formats them (arguments, plurals with `=n` and `#`, selects);
 *   - the PDF, read back by PDF.js as a reader's viewer would: tagged, in its
 *     language, its sections in order, the drawing a figure on a page of its
 *     own with its symbols' designations and linked items' keys as the
 *     requester may read them, "No access" otherwise, the string table's
 *     commissioning columns, the notices, every page numbered with the
 *     drawing's hash, stored text drawn inert, no link and no script, and
 *     the embedded font, never a standard one; the drawn underlay an image
 *     painted on the drawing's page behind the drawing, the one not drawn
 *     named.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import messages from '../../../messages/en.json';
import { canvasContentRecords } from '@/lib/canvas/restore';
import type { CanvasRecord } from '@/lib/canvas/schema';
import {
    electricalPackOf,
    packUnderlayRecord,
    packUnderlaysChanged,
    parsePackUnderlayRecord,
    planPackUnderlays,
    type PackUnderlayFile,
} from '@/lib/electrical/pack';
import { catalogueTranslator, formatMessage } from '@/lib/i18n/catalogue-format';
import { drawElectricalDrawing, drawingBounds, placeDrawingShapes, underlayPixelSizes } from '@/lib/pdf/electrical-drawing';
import { drawElectricalPackPdf, drawingWords, type ElectricalPackPdfModel } from '@/lib/pdf/electrical-pack-document';
import { electricalPackTranslator } from '@/lib/pdf/electrical-pack-labels';
import { createPdfDocument } from '@/lib/pdf/pdfKitFactory';
import { writePdfToFile } from '@/lib/pdf/write-to-file';
import sharp from 'sharp';

import { ASSET, CONDUCTOR, DOCUMENT, ELECTRICAL_RECORDS, IMAGE, IMAGE_ATTACHMENT_ID, INVERTER, MULTI_LINE_RECORDS, PAGE, PV_STRING, TERMINAL_END, TERMINAL_START } from '../../fixtures/canvas/records';
import { drawing, MODULE } from '../../helpers/electrical-drawing';

const HELPER = path.resolve(__dirname, '../../helpers/pdf-text.mjs');

interface Extracted {
    pages: string[];
    marked: boolean;
    roles: string[];
    images: Array<{ page: number; width: number; height: number }>;
}

function extract(file: string): Extracted {
    const read = JSON.parse(execFileSync(process.execPath, [HELPER, file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })) as Extracted;
    // A table cell and a notice wrap where the page's width says: read the words, not the lines.
    return { ...read, pages: read.pages.map((p) => p.replace(/\s+/g, ' ')) };
}

/** The fixture's records as the store path keeps them: each parsed by the canvas schema. */
function storedRecords(records: readonly unknown[]): CanvasRecord[] {
    const parsed = canvasContentRecords(JSON.stringify({ records }));
    if (!parsed) throw new Error('the fixture does not parse');
    return [...parsed.values()];
}

describe('formatMessage: the catalogue in the worker', () => {
    it('fills arguments, numbers in English digits, and leaves a missing one as its placeholder', () => {
        expect(formatMessage('{name}: {n} of {m}', { name: 'A', n: 1234 })).toBe('A: 1,234 of {m}');
    });

    it('chooses a plural by its exact case, then its English category, with # the number', () => {
        const room = messages.electrical.tables.noRoom;
        expect(formatMessage(room, { room: 0 })).toBe('This canvas takes no more work items.');
        expect(formatMessage(room, { room: 1 })).toBe('This canvas takes 1 more work item.');
        expect(formatMessage(room, { room: 12 })).toBe('This canvas takes 12 more work items.');
        expect(formatMessage(messages.electrical.tables.bill.unmeasured, { count: 2 })).toBe('2 conductors have no length and are not counted');
        expect(formatMessage(messages.electrical.tables.strings.layout, { name: 'Roof A', count: 1 })).toBe('Roof A: 1 module');
    });

    it('chooses a select case, else other', () => {
        expect(formatMessage('{kind, select, a {Alpha} other {Other {kind}}}', { kind: 'a' })).toBe('Alpha');
        expect(formatMessage('{kind, select, a {Alpha} other {Other {kind}}}', { kind: 'b' })).toBe('Other b');
    });

    it('reads a value as text, never as a template', () => {
        expect(formatMessage('Hello {name}', { name: '{count, plural, other {#}}' })).toBe('Hello {count, plural, other {#}}');
    });

    it('a translator over a namespace answers has() and names a missing key', () => {
        const t = catalogueTranslator(messages, 'electrical');
        expect(t('pack.heading')).toBe('Documentation pack');
        expect(t.has('pack.heading')).toBe(true);
        expect(t.has('pack.nothing')).toBe(false);
        expect(t('pack.nothing')).toBe('electrical.pack.nothing');
    });
});

describe('electricalPackOf', () => {
    it('reads the fixture: system data, devices by section, the underlay counted', () => {
        const pack = electricalPackOf(storedRecords(ELECTRICAL_RECORDS));
        expect(pack.system).toMatchObject({ pvModules: 12, pvModulesUncounted: 0, strings: 1, inverters: 1, inverterAcPowerKw: 5, inverterAcPowerPartial: false, batteries: 0, dcPeakPowerPartial: false });
        // No module rating on the drawing: no peak power, never a zero.
        expect(pack.system.dcPeakPowerWp).toBeUndefined();
        expect(pack.devices.conversion.map((d) => d.designation)).toEqual(['INV1', 'T1']);
        expect(pack.devices.protection.map((d) => d.designation)).toEqual(['Q1']);
        expect(pack.devices.earthing).toEqual([]);
        expect(pack.devices.conversion.find((d) => d.designation === 'T1')?.values).toEqual(
            expect.arrayContaining([
                { name: 'ratedPowerKva', value: 2500 },
                { name: 'vectorGroup', value: 'Dyn11' },
            ]),
        );
        expect(pack.underlays).toEqual([{ shapeId: 'shape:image1', attachmentId: IMAGE_ATTACHMENT_ID }]);
        expect(pack.tables.titleBlock?.project).toBe('House roof');
    });

    it('sums peak power and AC power over what is stated, and says when a symbol is left out', () => {
        const d = drawing()
            .symbol('shape:s1', 'pv-string', { ...MODULE, designation: 'S1', modulesInSeries: 10, pmaxWp: 400 })
            .symbol('shape:a1', 'pv-array', { ...MODULE, designation: 'A1', modulesInSeries: 8, stringsInParallel: 2, pmaxWp: 400 })
            .symbol('shape:s2', 'pv-string', { ...MODULE, designation: 'S2', pmaxWp: 400 })
            .symbol('shape:i1', 'inverter', { designation: 'I1', ratedAcPowerKw: 5 })
            .symbol('shape:i2', 'inverter', { designation: 'I2' })
            .symbol('shape:e1', 'earth-electrode', { designation: 'E1', electrodeKind: 'rod', resistanceOhm: 12 })
            .symbol('shape:met', 'earthing-terminal', { designation: 'MET' })
            .wire('shape:pe1', ['shape:e1', 'pe'], ['shape:met', 'pe-1'], 'PE', { designation: 'PE1', crossSectionMm2: '16', material: 'Cu', lengthM: 4 })
            .build();
        const records = [
            ...d.shapes.map((s) => ({ typeName: 'shape', ...s })),
            ...d.bindings.map((b) => ({ typeName: 'binding', ...b })),
        ];
        const pack = electricalPackOf(records);
        // S1 10 + A1 16 counted; S2 has no count.
        expect(pack.system.pvModules).toBe(26);
        expect(pack.system.pvModulesUncounted).toBe(1);
        expect(pack.system.dcPeakPowerWp).toBe(26 * 400);
        expect(pack.system.dcPeakPowerPartial).toBe(true);
        expect(pack.system.inverterAcPowerKw).toBe(5);
        expect(pack.system.inverterAcPowerPartial).toBe(true);
        expect(pack.devices.earthing.map((x) => x.designation)).toEqual(['E1', 'MET']);
        expect(pack.earthingConductors.map((c) => c.designation)).toEqual(['PE1']);
    });

    it("reads a multi-line drawing as the single-line drawing it stands for (4.6h): its strings at their inputs, each conductor as drawn", () => {
        const multi = electricalPackOf(storedRecords(MULTI_LINE_RECORDS));
        const single = electricalPackOf(storedRecords([DOCUMENT, PAGE, PV_STRING, INVERTER, CONDUCTOR, TERMINAL_START, TERMINAL_END]));
        expect(multi.system).toEqual(single.system);
        expect(multi.devices).toEqual(single.devices);
        const row = multi.tables.stringTable[0]!;
        expect(row.inputs).toEqual(single.tables.stringTable[0]!.inputs);
        // The + and − conductors are both the string's cables, and both are counted in the bill.
        expect(row.cables.map((c) => c.designation)).toEqual(['W1-', 'W1+']);
        const conductors = multi.tables.billOfMaterials.lines.flatMap((l) => (l.kind === 'conductor' ? [l] : []));
        expect(conductors.map((l) => [l.lengthM, l.conductorIds])).toEqual([[36, ['shape:wm', 'shape:wp']]]);
    });

    it('is the same whatever the records’ order', () => {
        const records = storedRecords(ELECTRICAL_RECORDS);
        expect(electricalPackOf([...records].reverse())).toEqual(electricalPackOf(records));
    });
});

describe('underlays: which are drawn and what the PDF records (decision 593)', () => {
    const file = (over: Partial<PackUnderlayFile> = {}): PackUnderlayFile => ({ name: 'roof.png', sha256: 'a'.repeat(64), check: 'CLEAN', allowed: false, preview: true, ...over });
    const underlays = [
        { shapeId: 'shape:u1', attachmentId: 'cmaaaaaaaaaaaaaaaaaaaaa1' },
        { shapeId: 'shape:u2', attachmentId: 'cmaaaaaaaaaaaaaaaaaaaaa2' },
        { shapeId: 'shape:u3', attachmentId: 'cmaaaaaaaaaaaaaaaaaaaaa3' },
        { shapeId: 'shape:u4', attachmentId: 'cmaaaaaaaaaaaaaaaaaaaaa4' },
        { shapeId: 'shape:u5', attachmentId: 'cmaaaaaaaaaaaaaaaaaaaaa5' },
        { shapeId: 'shape:u6', attachmentId: 'cmaaaaaaaaaaaaaaaaaaaaa6' },
        { shapeId: 'shape:u7', attachmentId: null },
    ];
    const files = new Map<string, PackUnderlayFile>([
        ['cmaaaaaaaaaaaaaaaaaaaaa1', file()],
        ['cmaaaaaaaaaaaaaaaaaaaaa2', file({ check: 'PENDING', preview: false, sha256: null })],
        ['cmaaaaaaaaaaaaaaaaaaaaa3', file({ check: 'QUARANTINED', preview: false })],
        ['cmaaaaaaaaaaaaaaaaaaaaa4', file({ check: 'UNCHECKED', allowed: true, preview: false })],
        ['cmaaaaaaaaaaaaaaaaaaaaa5', file({ preview: false })],
        ['cmaaaaaaaaaaaaaaaaaaaaa6', file()],
    ]);

    it('draws only an available file with its checked preview copy, names every other with why, and holds the limit', () => {
        const lines = planPackUnderlays(underlays, files, { max: 1 });
        expect(lines.map((l) => l.state)).toEqual(['drawn', 'checking', 'held', 'noPreview', 'noPreview', 'overLimit', 'notThisCanvas']);
        expect(lines[0]).toMatchObject({ name: 'roof.png', sha256: 'a'.repeat(64) });
        expect(lines[6]).toMatchObject({ name: null, attachmentId: null });
        // With no limit (the print view), both drawable files are drawn.
        expect(planPackUnderlays(underlays, files).filter((l) => l.state === 'drawn').map((l) => l.shapeId)).toEqual(['shape:u1', 'shape:u6']);
    });

    it('records what it drew and what may yet be drawn, and is stale when either changes', () => {
        const lines = planPackUnderlays(underlays, files, { max: 1 });
        const record = packUnderlayRecord(lines, files);
        // An allowed file is downloaded only and never gets a preview copy: it is not waited for; nor is one past the limit.
        expect(record).toEqual({ drawn: ['cmaaaaaaaaaaaaaaaaaaaaa1'], waiting: ['cmaaaaaaaaaaaaaaaaaaaaa2', 'cmaaaaaaaaaaaaaaaaaaaaa3', 'cmaaaaaaaaaaaaaaaaaaaaa5'] });
        expect(parsePackUnderlayRecord(JSON.parse(JSON.stringify(record)))).toEqual(record);
        expect(parsePackUnderlayRecord({ drawn: [1] })).toBeNull();
        expect(packUnderlaysChanged(record, files)).toBe(false);
        // The file being checked becomes available with its preview copy.
        expect(packUnderlaysChanged(record, new Map([...files, ['cmaaaaaaaaaaaaaaaaaaaaa2', file()]]))).toBe(true);
        // The preview copy of an available file is made.
        expect(packUnderlaysChanged(record, new Map([...files, ['cmaaaaaaaaaaaaaaaaaaaaa5', file()]]))).toBe(true);
        // A drawn one is gone.
        const gone = new Map(files);
        gone.delete('cmaaaaaaaaaaaaaaaaaaaaa1');
        expect(packUnderlaysChanged(record, gone)).toBe(true);
    });

    it('a read that fails is not drawn and not waited for', () => {
        const lines = planPackUnderlays(underlays, files, { max: 1 }).map((l) => (l.state === 'drawn' ? { ...l, state: 'unreadable' as const } : l));
        expect(packUnderlayRecord(lines, files).drawn).toEqual([]);
        expect(packUnderlayRecord(lines, files).waiting).not.toContain('cmaaaaaaaaaaaaaaaaaaaaa1');
    });
});

describe('the drawing: what is placed', () => {
    it('places every shape but the image, parents before children, in index order', () => {
        const placed = placeDrawingShapes(storedRecords(ELECTRICAL_RECORDS));
        const ids = placed.map((p) => p.shape.id);
        expect(ids).not.toContain('shape:image1');
        expect(ids).toEqual(expect.arrayContaining(['shape:pv1', 'shape:inv1', 'shape:w1', 'shape:tb1', 'shape:al1', 'shape:tr1', 'shape:rmu1', 'shape:w2']));
        expect(drawingBounds(placed)).not.toBeNull();
    });

    it('places an image only when it is an underlay to draw, and counts it in the bounds', () => {
        const records = storedRecords(ELECTRICAL_RECORDS);
        const without = drawingBounds(placeDrawingShapes(records))!;
        const placed = placeDrawingShapes(records, new Set(['shape:image1']));
        expect(placed.map((p) => p.shape.id)).toContain('shape:image1');
        const withImage = drawingBounds(placed)!;
        // The image sits at (900, 600), 320 × 200: the bounds reach its far corner.
        expect(withImage.x1).toBeGreaterThanOrEqual(1220);
        expect(withImage.y1).toBeGreaterThanOrEqual(800);
        expect(withImage.x1 >= without.x1 && withImage.y1 >= without.y1).toBe(true);
    });

    it('sizes an underlay for its printed size at the density asked, never past the edge', () => {
        const records = storedRecords(ELECTRICAL_RECORDS);
        const roomy = underlayPixelSizes(records, new Set(['shape:image1']), { width: 10_000, height: 10_000 }, { dpi: 72, maxEdge: 5000 });
        // At scale 1 and 72 dpi a unit is a pixel.
        expect(roomy.get('shape:image1')).toEqual({ width: 320, height: 200 });
        const small = underlayPixelSizes(records, new Set(['shape:image1']), { width: 500, height: 700 }, { dpi: 150, maxEdge: 5000 });
        expect(small.get('shape:image1')!.width).toBeLessThan(320 * (150 / 72));
        const capped = underlayPixelSizes(records, new Set(['shape:image1']), { width: 10_000, height: 10_000 }, { dpi: 600, maxEdge: 400 });
        expect(capped.get('shape:image1')).toEqual({ width: 400, height: 400 });
    });

    it('draws the underlays first, behind every other shape', () => {
        const doc = createPdfDocument({ workspaceName: 'W', title: 'T', generatedAt: '2026-12-02T10:00:00Z', lang: 'en' });
        const calls: string[] = [];
        for (const name of ['image', 'stroke', 'fill', 'fillAndStroke', 'text'] as const) {
            const original = doc[name].bind(doc) as (...args: unknown[]) => unknown;
            (doc as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
                calls.push(name);
                return original(...args);
            };
        }
        const t = electricalPackTranslator();
        const drawn = drawElectricalDrawing(
            doc,
            { records: storedRecords(ELECTRICAL_RECORDS), itemRef: () => null, words: drawingWords(t), underlays: new Map([['shape:image1', { attachmentId: IMAGE_ATTACHMENT_ID, data: PICTURE }]]) },
            { x: 50, y: 80, width: 495, height: 680 },
        );
        expect(drawn).not.toBeNull();
        expect(calls[0]).toBe('image');
        expect(calls.filter((c) => c === 'image')).toHaveLength(1);
        doc.end();
    });

    it("draws a multi-line drawing's cores: each a lead and a circle, more marks than its single-line twin (4.6h)", () => {
        const count = (records: readonly unknown[]) => {
            const doc = createPdfDocument({ workspaceName: 'W', title: 'T', generatedAt: '2026-12-02T10:00:00Z', lang: 'en' });
            let marks = 0;
            for (const name of ['stroke', 'fill', 'fillAndStroke'] as const) {
                const original = doc[name].bind(doc) as (...args: unknown[]) => unknown;
                (doc as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
                    marks += 1;
                    return original(...args);
                };
            }
            const drawn = drawElectricalDrawing(doc, { records: storedRecords(records), itemRef: () => null, words: drawingWords(electricalPackTranslator()), underlays: new Map() }, { x: 50, y: 80, width: 495, height: 680 });
            doc.end();
            expect(drawn).not.toBeNull();
            return marks;
        };
        expect(count(MULTI_LINE_RECORDS)).toBeGreaterThan(count([DOCUMENT, ...MULTI_LINE_RECORDS.slice(1)]));
    });

    it('has nothing to draw on an empty canvas', () => {
        expect(drawingBounds(placeDrawingShapes(storedRecords([DOCUMENT, PAGE])))).toBeNull();
    });
});

const PLANTED = 'Roof <script>alert(1)</script> **bold** [x](javascript:alert(1))\u0000‮evil‬';

/** An underlay's picture as the render hands it over: a JPEG on white, 64 × 40. */
let PICTURE: Buffer;
beforeAll(async () => {
    PICTURE = await sharp({ create: { width: 64, height: 40, channels: 3, background: { r: 200, g: 40, b: 40 } } }).jpeg().toBuffer();
});

/** A second underlay on the drawing, on a held file. */
const ASSET_2 = { ...ASSET, id: 'asset:img2', props: { ...ASSET.props, src: 'islestone-file:cmfixtureattachment000002' } };
const IMAGE_2 = { ...IMAGE, id: 'shape:image2', index: 'aB', x: 1300, props: { ...IMAGE.props, assetId: ASSET_2.id } };

describe('the pack PDF, read back', () => {
    let dir: string;
    let file: string;
    let extracted: Extracted;
    let text: string;
    let raw: string;

    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-pdf-'));
        file = path.join(dir, 'pack.pdf');
        const records = storedRecords([...ELECTRICAL_RECORDS, ASSET_2, IMAGE_2]).map((r) =>
            r.typeName === 'shape' && r.type === 'islestone-title-block' ? ({ ...r, props: { ...r.props, project: 'Покрив <b>А</b>' } } as CanvasRecord) : r,
        );
        const model: ElectricalPackPdfModel = {
            workspaceName: 'Acme <b>Ltd</b>',
            pageTitle: PLANTED,
            savedAt: '1 Dec 2026, 09:00 (Europe/Sofia)',
            madeAt: '2 Dec 2026, 10:00 (Europe/Sofia)',
            contentHash: 'c'.repeat(64),
            pack: electricalPackOf(records),
            records,
            // The inverter's linked item is readable; the work item shape's is not.
            items: new Map([['cmitem000000000000000002', { key: 'ISL-2', title: 'Fit the inverter' }]]),
            datasheets: [{ name: 'Inverter <i>datasheet</i>.pdf', bytes: 2048, sha256: 'e'.repeat(64), state: 'available' }],
            datasheetsNotListed: 0,
            underlays: [
                { shapeId: 'shape:image1', attachmentId: IMAGE_ATTACHMENT_ID, name: 'Roof plan.png', sha256: 'f'.repeat(64), state: 'drawn' },
                { shapeId: 'shape:image2', attachmentId: 'cmfixtureattachment000002', name: 'Old survey.png', sha256: null, state: 'held' },
            ],
            underlayImages: new Map([['shape:image1', { attachmentId: IMAGE_ATTACHMENT_ID, data: PICTURE }]]),
        };
        const t = electricalPackTranslator();
        const doc = createPdfDocument({ workspaceName: model.workspaceName, title: t('pack.documentTitle', { title: 'Roof' }), generatedAt: '2026-12-02T10:00:00Z', lang: 'en' });
        drawElectricalPackPdf(doc, model, t);
        await writePdfToFile(doc, file);
        extracted = extract(file);
        text = extracted.pages.join('\n');
        raw = fs.readFileSync(file).toString('latin1');
    }, 60_000);

    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('opens on the page title, the pack and both notices', () => {
        const first = extracted.pages[0]!;
        expect(first).toContain('Documentation pack');
        expect(first).toContain('IEC 62446-1');
        expect(first).toContain('It is not a declaration');
        expect(first).toContain('They are not a design verification');
        expect(first).toContain('Покрив <b>А</b>');
        expect(first).toContain('System data');
    });

    it('draws the single-line diagram on a page of its own, from the stored records', () => {
        const page = extracted.pages[1]!;
        expect(page).toContain('Single-line diagram');
        for (const designation of ['PV1', 'INV1', 'W1', 'T1', 'Q1', 'W2', 'Roof A']) expect(page).toContain(designation);
        // A linked item's key as the requester may read it; a shape on an item they cannot read says so.
        expect(page).toContain('ISL-2');
        expect(page).toContain('No access');
        expect(extracted.roles).toContain('Figure');
    });

    it('carries the tables, the devices, the datasheets and what the pack does not hold', () => {
        for (const heading of ['String table', 'Voc measured (V)', 'Insulation resistance (MΩ)', 'Conversion and storage', 'Protective devices', 'Earthing and bonding', 'Equipment list', 'Datasheets', 'Not in this pack']) {
            expect(text).toContain(heading);
        }
        expect(text).toContain('Inverter <i>datasheet</i>.pdf');
        expect(text.replace(/ /g, '')).toContain('e'.repeat(64));
        expect(text).toContain('Ring main unit');
        expect(text).toContain('underlay image on the drawing is not drawn');
    });

    it('draws the underlay to draw as an image on the drawing\'s page and names the one it does not draw', () => {
        expect(extracted.images).toEqual([{ page: 2, width: 64, height: 40 }]);
        const page = extracted.pages[1]!;
        expect(page).toContain('Underlays');
        expect(page).toContain('Roof plan.png');
        expect(page).toContain('Drawn');
        expect(page).toContain('Old survey.png');
        expect(page).toContain('Not drawn: held');
    });

    it('draws stored text inert: markup as characters, control characters gone', () => {
        expect(text).toContain('<script>alert(1)</script>');
        expect(text).toContain('**bold**');
        expect(text).not.toMatch(/[\u0000-\u0008\u000B-\u001F‪-‮]/);
        expect(raw).not.toMatch(/\/URI|\/JavaScript|\/JS\s|\/Launch|\/OpenAction/);
    });

    it('is tagged in its language, in the embedded font, every page numbered with the drawing’s hash', () => {
        expect(extracted.marked).toBe(true);
        expect(raw).toMatch(/\/Lang\s*\(en\)/);
        for (const role of ['Document', 'H1', 'H2', 'P', 'Table', 'Figure']) expect(extracted.roles).toContain(role);
        expect(raw).not.toMatch(/\/BaseFont\s*\/(Helvetica|Times|Courier)/);
        const pages = extracted.pages.length;
        extracted.pages.forEach((page, i) => {
            expect(page).toContain(`Page ${i + 1} of ${pages}`);
            expect(page).toContain(`Drawing SHA-256 ${'c'.repeat(64)}`);
        });
    });

    it('prints no check result', () => {
        expect(text).not.toContain('Within limits');
        expect(text).not.toMatch(/\bWarning\b/);
    });
});
