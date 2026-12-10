/**
 * Where the PDF preview's worker is served from (sub-phase 4.4b;
 * docs/porting/maps/4.4.md, "Downloads and previews"; decision 459): PDFs are
 * drawn in the browser by pdf.js (`pdfjs-dist`, Apache-2.0), whose worker is
 * served from the app's own origin. `scripts/pdfjs-assets.mjs` copies the
 * installed `pdfjs-dist`'s minified worker into `public/pdfjs/<version>/`
 * before `npm run build` and `npm run dev` (gitignored), named `.js` so the
 * edge serves it as a static file; it refuses an installed version other than
 * this one, so the served path and the library cannot disagree.
 *
 * Client-safe. Written fresh for Islestone.
 */

/** The pinned `pdfjs-dist` (package.json). */
export const PDFJS_VERSION = '6.5.438';

/** The worker the preview hands pdf.js (`GlobalWorkerOptions.workerSrc`). */
export const PDF_WORKER_SRC = `/pdfjs/${PDFJS_VERSION}/pdf.worker.min.js`;
