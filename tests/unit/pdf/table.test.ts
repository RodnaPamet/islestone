/**
 * PDF table helper.
 *
 * Copied from inflect-compliance `tests/pdf/table.test.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and adapted
 * (`PROVENANCE.md`): Islestone's `createPdfDocument` (E12's font, tagged), and
 * a case for the tagged table added.
 */
import { autoColumnWidths, renderTable } from '@/lib/pdf/table';
import { CONTENT_WIDTH, createPdfDocument } from '@/lib/pdf/pdfKitFactory';
import { SAFE_BOTTOM_Y } from '@/lib/pdf/layout';

const META = { workspaceName: 'Acme Corp', title: 'Checklist record', generatedAt: '2026-05-24T12:00:00Z', lang: 'en' };

describe('autoColumnWidths', () => {
    it('distributes widths proportionally', () => {
        const widths = autoColumnWidths([1, 1, 1]);
        expect(widths).toHaveLength(3);
        for (const w of widths) expect(w).toBeCloseTo(CONTENT_WIDTH / 3, 1);
    });

    it('sums to CONTENT_WIDTH', () => {
        expect(autoColumnWidths([2, 3, 1, 4]).reduce((s, w) => s + w, 0)).toBeCloseTo(CONTENT_WIDTH, 1);
    });

    it('respects relative weights', () => {
        const widths = autoColumnWidths([1, 3]);
        expect(widths[1]).toBeCloseTo(widths[0]! * 3, 1);
    });

    it('handles single column', () => {
        expect(autoColumnWidths([1])[0]).toBeCloseTo(CONTENT_WIDTH, 1);
    });
});

describe('renderTable — a cell never draws past its row (#5316)', () => {
    it('clips a cell longer than the row cap instead of overprinting the rows below', () => {
        const doc = createPdfDocument(META);
        const columns = [
            { key: 'who', header: 'Who', width: 120 },
            { key: 'notes', header: 'Notes', width: 88 },
            { key: 'decision', header: 'Decision', width: CONTENT_WIDTH - 208 },
        ];
        const longNote = 'The reviewer recorded a long justification. '.repeat(120);
        const rows = [
            { who: 'alice', notes: 'short', decision: 'KEEP' },
            { who: 'bob', notes: longNote, decision: 'REVOKE' },
            { who: 'carol', notes: 'short', decision: 'KEEP' },
            { who: 'dave', notes: 'short', decision: 'KEEP' },
        ];
        const calls: Array<{ text: string; y: number; yAfter: number; pageBefore: number; pageAfter: number }> = [];
        const realText = doc.text.bind(doc);
        jest.spyOn(doc, 'text').mockImplementation(((...args: unknown[]) => {
            const [text, , y] = args as [string, number, number];
            const pageBefore = doc.bufferedPageRange().count;
            const out = (realText as (...a: unknown[]) => PDFKit.PDFDocument)(...args);
            calls.push({ text, y, yAfter: doc.y, pageBefore, pageAfter: doc.bufferedPageRange().count });
            return out;
        }) as typeof doc.text);

        renderTable(doc, columns, rows);

        const cells = calls.filter((c) => !['Who', 'Notes', 'Decision'].includes(c.text));
        for (const c of cells) {
            expect(c.pageAfter).toBe(c.pageBefore);
            expect(c.yAfter).toBeLessThanOrEqual(SAFE_BOTTOM_Y);
        }
        const note = cells.find((c) => c.text === longNote)!;
        const carol = cells.find((c) => c.text === 'carol')!;
        if (carol.pageBefore === note.pageBefore) expect(note.yAfter).toBeLessThanOrEqual(carol.y);
        doc.end();
    });
});

describe('renderTable — tagged under a structure parent (4.5c)', () => {
    it('adds a Table with a row per data row and the header, each cell its own element', () => {
        const doc = createPdfDocument(META);
        doc.on('data', () => {});
        const root = doc.struct('Document');
        doc.addStructure(root);
        const added: string[] = [];
        const realStruct = doc.struct.bind(doc);
        jest.spyOn(doc, 'struct').mockImplementation(((type: string, ...rest: unknown[]) => {
            added.push(type);
            return (realStruct as (...a: unknown[]) => PDFKit.PDFStructureElement)(type, ...rest);
        }) as typeof doc.struct);
        renderTable(doc, [{ key: 'a', header: 'A', width: 100 }, { key: 'b', header: 'B', width: 100 }], [{ a: '1', b: '2' }, { a: '3', b: '4' }], undefined, undefined, root);
        root.end();
        doc.end();
        expect(added.filter((t) => t === 'Table')).toHaveLength(1);
        expect(added.filter((t) => t === 'TR')).toHaveLength(3);
        expect(added.filter((t) => t === 'TH')).toHaveLength(2);
        expect(added.filter((t) => t === 'TD')).toHaveLength(4);
    });
});
