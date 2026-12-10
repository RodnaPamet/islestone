/**
 * The PDF font (sub-phase 4.5c; ADR 0007 E12 as amended by owner decision
 * 474): Noto Sans 2.015, its regular and its bold file, OFL-1.1, covering
 * Cyrillic. The files and their sha256 are recorded in
 * `assets/fonts/noto-sans/font.json` (held by
 * `tests/guards/pdf-font-pinned.test.ts`); the worker image copies that
 * directory to `/app/assets/fonts` beside its `dist/`, and the worker runs
 * from `/app`, so the files are found from the working directory as they are
 * in a checkout. The app image carries no font file (E12).
 *
 * No standard PDF font is ever named (`tests/guards/pdf-renderer-seam.test.ts`
 * refuses `font('Helvetica` and the other thirteen): a standard font covers
 * no Cyrillic, and naming one would load its AFM metrics from PDFKit's own
 * package files.
 */
import path from 'node:path';

const FONT_DIR = ['assets', 'fonts', 'noto-sans'];

/** The names the documents register the two files under. */
export const FONT = {
    body: 'IslestoneBody',
    bold: 'IslestoneBold',
} as const;

export interface PdfFontFiles {
    regular: string;
    bold: string;
}

/** The two files, from the working directory (the repository, or `/app` in the worker image). */
export function pdfFontFiles(root: string = process.cwd()): PdfFontFiles {
    return {
        regular: path.join(root, ...FONT_DIR, 'NotoSans-Regular.ttf'),
        bold: path.join(root, ...FONT_DIR, 'NotoSans-Bold.ttf'),
    };
}
