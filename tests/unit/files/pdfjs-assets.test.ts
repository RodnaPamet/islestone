/**
 * pdf.js's worker for the PDF preview (sub-phase 4.4b; decision 459;
 * `scripts/pdfjs-assets.mjs`, `src/lib/files/pdf-assets.ts`): the installed
 * `pdfjs-dist`'s minified worker is copied into `public/pdfjs/<version>/` as a
 * `.js` file with its licence, the served path names the pinned version, and
 * an installed version other than the declared one is refused.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PDFJS_VERSION, PDF_WORKER_SRC } from '@/lib/files/pdf-assets';

import { copyPdfjsAssets, declaredPdfjsVersion } from '../../../scripts/pdfjs-assets.mjs';
import { REPO_ROOT } from '../../helpers/git-files';

function fakeRoot(installed: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfjs-assets-'));
    fs.mkdirSync(path.join(root, 'src/lib/files'), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'src/lib/files/pdf-assets.ts'), path.join(root, 'src/lib/files/pdf-assets.ts'));
    const pkg = path.join(root, 'node_modules/pdfjs-dist');
    fs.mkdirSync(path.join(pkg, 'build'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'pdfjs-dist', version: installed }));
    fs.writeFileSync(path.join(pkg, 'build/pdf.worker.min.mjs'), 'worker');
    fs.writeFileSync(path.join(pkg, 'build/pdf.min.mjs'), 'library');
    fs.writeFileSync(path.join(pkg, 'LICENSE'), 'Apache-2.0');
    // A stale copy from an earlier version is removed.
    fs.mkdirSync(path.join(root, 'public/pdfjs/1.0.0'), { recursive: true });
    fs.writeFileSync(path.join(root, 'public/pdfjs/1.0.0/pdf.worker.min.js'), 'old');
    return root;
}

describe('the PDF preview worker', () => {
    it('is served under a path that names the pinned, installed version', () => {
        expect(PDF_WORKER_SRC).toBe(`/pdfjs/${PDFJS_VERSION}/pdf.worker.min.js`);
        expect(declaredPdfjsVersion(REPO_ROOT)).toBe(PDFJS_VERSION);
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
        expect(pkg.dependencies['pdfjs-dist']).toBe(PDFJS_VERSION);
    });

    it('copies the worker as .js with its licence and nothing else', () => {
        const root = fakeRoot(PDFJS_VERSION);
        try {
            const { target, files } = copyPdfjsAssets(root);
            expect(target).toBe(path.join(root, 'public/pdfjs', PDFJS_VERSION));
            expect(fs.readdirSync(target).sort()).toEqual([...files].sort());
            expect(fs.readFileSync(path.join(target, 'pdf.worker.min.js'), 'utf8')).toBe('worker');
            expect(fs.readdirSync(path.join(root, 'public/pdfjs'))).toEqual([PDFJS_VERSION]);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('refuses an installed version other than the declared one', () => {
        const root = fakeRoot('6.5.439');
        try {
            expect(() => copyPdfjsAssets(root)).toThrow(/6\.5\.439 is installed but src\/lib\/files\/pdf-assets\.ts names 6\.5\.438/);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
