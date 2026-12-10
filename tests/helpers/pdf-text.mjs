/**
 * Print a PDF's text layer, page by page, as JSON: `node tests/helpers/pdf-text.mjs <file>`
 * writes `{ "pages": ["…"], "info": { … }, "marked": true, "roles": ["Document", …] }`
 * to standard output: the text of each page, the document information, whether
 * it is tagged, and the structure roles its pages carry.
 *
 * A child process, because PDF.js is an ES module Jest's CommonJS projects
 * cannot load; the tests of a checklist record's PDF (4.5c) read what a
 * reader's PDF viewer would extract. Uses PDF.js's legacy build for Node,
 * with no worker, no font files and no evaluation of the document's scripts.
 *
 * Written fresh for Islestone.
 */
import fs from 'node:fs';

const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
const data = new Uint8Array(fs.readFileSync(process.argv[2]));
const task = getDocument({ data, isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0 });
const doc = await task.promise;
const pages = [];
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
}
const meta = await doc.getMetadata();
const markInfo = await doc.getMarkInfo();
const marked = markInfo instanceof Map ? markInfo.get('Marked') === true : markInfo?.Marked === true;
process.stdout.write(JSON.stringify({ pages, info: meta.info, marked, roles: [...roles].sort() }));
await task.destroy();
