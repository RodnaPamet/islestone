/**
 * Property fuzzing of the CSV import file's reader (sub-phase 5.5a; owner
 * decision 739; `src/lib/import/csv-file.ts`). Run at 100 cases on a pull
 * request and 20,000 at night (`.github/workflows/perf.yml`, `intake-fuzz`).
 *
 *   - the chunked reader (`CsvRowReader`) equals the whole-text reader
 *     (`parseDelimited`) over any text cut into any pieces;
 *   - the streaming encoding guess (`EncodingSniffer`) equals the whole-file
 *     one over any bytes cut into any chunks;
 *   - a table written by an RFC 4180 writer reads back cell for cell;
 *   - `readImportFile` never throws, and answers a file or one named refusal;
 *   - reading takes time linear in the text: a long run of quotes,
 *     delimiters or line breaks reads within a fixed budget.
 */
import fc from 'fast-check';

import { CsvRowReader, detectEncoding, EncodingSniffer, IMPORT_CSV_DELIMITERS, parseDelimited, readImportFile, type ImportCsvDelimiter } from '@/lib/import/csv-file';

import { assertFuzz, bestTimeMs, fuzzTimeout } from '../../../helpers/fuzz';

const delimiterArb = fc.constantFrom<ImportCsvDelimiter>(...IMPORT_CSV_DELIMITERS);
/** Text dense in the characters the reader treats specially. */
const csvTextArb = fc.string({ unit: fc.constantFrom('a', 'б', ' ', ',', ';', '\t', '"', '\r', '\n', 'x'), maxLength: 120 });

function cuts(length: number, points: number[]): Array<[number, number]> {
    const at = [...new Set(points.map((p) => p % (length + 1)))].sort((a, b) => a - b);
    const out: Array<[number, number]> = [];
    let from = 0;
    for (const p of at) {
        out.push([from, p]);
        from = p;
    }
    out.push([from, length]);
    return out;
}

function readInPieces(text: string, delimiter: ImportCsvDelimiter, points: number[]) {
    const reader = new CsvRowReader(delimiter);
    const rows = [];
    for (const [a, b] of cuts(text.length, points)) rows.push(...reader.push(text.slice(a, b)));
    const last = reader.end();
    return last === null ? null : [...rows, ...last];
}

function writeCell(cell: string, delimiter: string): string {
    return /["\r\n]/.test(cell) || cell.includes(delimiter) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

describe('the CSV import file under fuzzing', () => {
    it('reads text cut into any pieces exactly as it reads the whole text', () => {
        assertFuzz(
            fc.property(csvTextArb, delimiterArb, fc.array(fc.nat(), { maxLength: 8 }), (text, delimiter, points) => {
                expect(readInPieces(text, delimiter, points)).toEqual(parseDelimited(text, delimiter));
            }),
        );
    }, fuzzTimeout(2));

    it('guesses the encoding of bytes read in chunks exactly as of the whole file', () => {
        const byteArb = fc.oneof(fc.integer({ min: 0, max: 255 }), fc.constantFrom(0xef, 0xbb, 0xbf, 0xff, 0xfe, 0xc0, 0xe0, 0xd0, 0x80));
        assertFuzz(
            fc.property(fc.uint8Array({ maxLength: 64 }).chain((a) => fc.tuple(fc.constant(a), fc.array(byteArb, { maxLength: 64 }))), fc.array(fc.nat(), { maxLength: 6 }), ([prefix, more], points) => {
                const bytes = Uint8Array.from([...prefix, ...more]);
                const sniffer = new EncodingSniffer();
                for (const [a, b] of cuts(bytes.length, points)) sniffer.push(bytes.subarray(a, b));
                const { bytes: count, ...result } = sniffer.result();
                expect(result).toEqual(detectEncoding(bytes));
                expect(count).toBe(bytes.length);
            }),
        );
    }, fuzzTimeout(2));

    it('reads back a table an RFC 4180 writer wrote, cell for cell', () => {
        const cellArb = fc.string({ unit: fc.constantFrom('a', 'Я', ' ', ',', ';', '\t', '"', '\n', '\r\n', '1'), minLength: 1, maxLength: 12 });
        assertFuzz(
            fc.property(delimiterArb, fc.integer({ min: 1, max: 5 }).chain((w) => fc.array(fc.array(cellArb, { minLength: w, maxLength: w }), { minLength: 1, maxLength: 6 })), (delimiter, table) => {
                // A row whose cells are all blank is no row; the property is about the others.
                const kept = table.filter((r) => r.some((c) => c.trim().length > 0));
                const text = table.map((r) => r.map((c) => writeCell(c, delimiter)).join(delimiter)).join('\r\n');
                expect(parseDelimited(text, delimiter)!.map((r) => r.cells)).toEqual(kept);
            }),
        );
    }, fuzzTimeout(2));

    it('never throws on any bytes, answering a file or one named refusal', () => {
        assertFuzz(
            fc.property(fc.oneof(fc.uint8Array({ maxLength: 256 }), csvTextArb.map((t) => new TextEncoder().encode(t))), (bytes) => {
                const result = readImportFile(bytes);
                if (result.ok) {
                    expect(result.file.headers.length).toBeGreaterThan(0);
                    expect(result.file.rows.length).toBeGreaterThan(0);
                    for (const row of result.file.rows) expect(row.line).toBeGreaterThan(1);
                } else {
                    expect(result.reason).toMatch(/^IMPORT_CSV_/);
                }
            }),
        );
    }, fuzzTimeout(2));

    it('reads a long run of any special character in linear time', () => {
        for (const ch of ['"', ',', ';', '\t', '\n', '\r', '""']) {
            const text = `a,b\n${ch.repeat(200_000)}x`;
            const ms = bestTimeMs(() => {
                parseDelimited(text, ',');
                const r = new CsvRowReader(',');
                for (let i = 0; i < text.length; i += 4_096) r.push(text.slice(i, i + 4_096));
                r.end();
            }, 1_000);
            expect(ms).toBeLessThan(1_000);
        }
    }, 60_000);
});
