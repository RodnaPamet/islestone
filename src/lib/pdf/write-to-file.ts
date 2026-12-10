/**
 * Stream a PDFKit document to a file, never holding it whole in memory
 * (sub-phase 4.5c; docs/porting/maps/4.5.md, "The PDF").
 *
 * The rule `collect-buffer.ts` (copied from inflect-compliance) states
 * applies here too: the listeners are attached, and the pipe made, before
 * `doc.end()`; PDFKit emits as soon as the document ends, so a writer that
 * ended first would file a short or empty PDF that still hashes and still
 * reads as success. Resolves with the bytes written once the file is closed.
 */
import fs from 'node:fs';

export function writePdfToFile(doc: PDFKit.PDFDocument, file: string): Promise<number> {
    return new Promise((resolve, reject) => {
        const out = fs.createWriteStream(file, { mode: 0o600 });
        let failed = false;
        const fail = (err: unknown) => {
            if (failed) return;
            failed = true;
            out.destroy();
            reject(err instanceof Error ? err : new Error(String(err)));
        };
        doc.on('error', fail);
        out.on('error', fail);
        out.on('close', () => {
            if (!failed) resolve(out.bytesWritten);
        });
        doc.pipe(out);
        // Piped above, ended here — in this order, always.
        doc.end();
    });
}
