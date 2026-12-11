/**
 * Print a PDF's text layer, page by page, as JSON: `node tests/helpers/pdf-text.mjs <file>`
 * writes `{ "pages": ["…"], "info": { … }, "marked": true, "roles": ["Document", …],
 * "images": [{ "page": 2, "width": 120, "height": 80 }] }` to standard output:
 * the text of each page, the document information, whether it is tagged, the
 * structure roles its pages carry, and every image a page paints with its
 * pixel size (4.6g's underlays, owner decision 593).
 *
 * A child process, because PDF.js is an ES module Jest's CommonJS projects
 * cannot load; the tests of a checklist record's PDF (4.5c) read what a
 * reader's PDF viewer would extract. Uses PDF.js's legacy build for Node,
 * with no worker, no font files and no evaluation of the document's scripts.
 *
 * Written fresh for Islestone.
 */
import fs from 'node:fs';

const { getDocument, OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
const data = new Uint8Array(fs.readFileSync(process.argv[2]));
const task = getDocument({ data, isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0 });
const doc = await task.promise;
const pages = [];
const images = [];
const roles = new Set();
const walk = (node) => {
    if (node && typeof node === 'object') {
        if (typeof node.role === 'string') roles.add(node.role);
        for (const child of node.children ?? []) walk(child);
    }
};
for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    pages.push(content.items.map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : '')).join(''));
    walk(await page.getStructTree());
    const ops = await page.getOperatorList();
    ops.fnArray.forEach((fn, k) => {
        if (fn === OPS.paintImageXObject) images.push({ page: i, width: ops.argsArray[k][1], height: ops.argsArray[k][2] });
    });
}
const meta = await doc.getMetadata();
const markInfo = await doc.getMarkInfo();
const marked = markInfo instanceof Map ? markInfo.get('Marked') === true : markInfo?.Marked === true;
process.stdout.write(JSON.stringify({ pages, info: meta.info, marked, roles: [...roles].sort(), images }));
await task.destroy();
