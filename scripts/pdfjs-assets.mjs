#!/usr/bin/env node
/**
 * Copy pdf.js's worker into `public/` (sub-phase 4.4b; decision 459;
 * `src/lib/files/pdf-assets.ts`).
 *
 * The PDF preview draws pages in the browser with `pdfjs-dist`, whose worker
 * runs from the app's own origin (`PDF_WORKER_SRC`), never a CDN. This
 * copies the installed package's `build/pdf.worker.min.mjs` into
 * `public/pdfjs/<version>/pdf.worker.min.js` (gitignored; `npm run build` and
 * `npm run dev` run it first, after the canvas's assets) with pdf.js's
 * licence beside it. The `.js` name is what the edge serves as a static file;
 * the worker is started as a module either way. It refuses an installed
 * version other than the one `src/lib/files/pdf-assets.ts` names.
 *
 * Written fresh for Islestone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The version `src/lib/files/pdf-assets.ts` declares (read as text: this script runs before any build). */
export function declaredPdfjsVersion(root = ROOT) {
    const src = fs.readFileSync(path.join(root, 'src/lib/files/pdf-assets.ts'), 'utf8');
    const m = /export const PDFJS_VERSION = '([^']+)';/.exec(src);
    if (!m) throw new Error('src/lib/files/pdf-assets.ts declares no PDFJS_VERSION');
    return m[1];
}

export function copyPdfjsAssets(root = ROOT) {
    const version = declaredPdfjsVersion(root);
    const pkgDir = path.join(root, 'node_modules', 'pdfjs-dist');
    const installed = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).version;
    if (installed !== version) {
        throw new Error(`pdfjs-dist ${installed} is installed but src/lib/files/pdf-assets.ts names ${version}`);
    }
    const target = path.join(root, 'public', 'pdfjs', version);
    fs.rmSync(path.join(root, 'public', 'pdfjs'), { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(path.join(pkgDir, 'build', 'pdf.worker.min.mjs'), path.join(target, 'pdf.worker.min.js'));
    fs.copyFileSync(path.join(pkgDir, 'LICENSE'), path.join(target, 'LICENSE'));
    return { version, target, files: ['pdf.worker.min.js', 'LICENSE'] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { target, files } = copyPdfjsAssets();
    console.log(`pdfjs-assets: ${files.length} files into ${path.relative(ROOT, target)}`);
}
