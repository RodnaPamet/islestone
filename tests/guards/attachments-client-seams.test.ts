/**
 * The upload client and the PDF library stay behind one door each, loaded on
 * demand (sub-phase 4.4b; docs/porting/maps/4.4.md, "The upload path",
 * "Downloads and previews"; decisions 453 and 461):
 *
 *   1. In `src/` and `scripts/`, only `src/components/work-items/data/use-uploads.ts`
 *      names `@uppy/*`, and it names only `@uppy/core` and `@uppy/tus` (no
 *      dashboard, drop UI, companion or remote source).
 *   2. Only `src/components/work-items/attachments/PdfPages.tsx` names
 *      `pdfjs-dist`.
 *   3. Each does so through a dynamic `import()` (or `import type`), never a
 *      static value import, so neither library reaches a page's first load;
 *      and `PdfPages` itself is reached only through a dynamic `import()`.
 *
 * The population comes from git; the detectors prove themselves against a
 * planted repository. Written fresh for Islestone.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';
import { analyseModule, resolveSpecifier, SOURCE_EXTENSIONS } from '../helpers/import-graph';
import { codeOf } from '../helpers/source-blocks';

const UPLOADS = 'src/components/work-items/data/use-uploads.ts';
const PDF = 'src/components/work-items/attachments/PdfPages.tsx';

const isSource = (f: string) => SOURCE_EXTENSIONS.some((ext) => f.endsWith(ext)) && !f.endsWith('.d.ts');
const namesUppy = (spec: string) => spec.startsWith('@uppy/');
const namesPdfjs = (spec: string) => spec === 'pdfjs-dist' || spec.startsWith('pdfjs-dist/');

/** Every file in `src/` and `scripts/` naming a package `names` matches, with the specifiers it names. */
export function importersOf(root: string, names: (spec: string) => boolean): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const f of gitFiles(root).filter((x) => /^(src|scripts)\//.test(x) && isSource(x))) {
        const specs = analyseModule(fs.readFileSync(path.join(root, f), 'utf8'), f).specifiers.filter(names);
        if (specs.length > 0) out[f] = [...new Set(specs)].sort();
    }
    return out;
}

/** The specifiers `file` names with a static value import or export (not `import type`, not `import()`). */
export function staticallyImported(root: string, file: string, specs: readonly string[]): string[] {
    const code = codeOf(fs.readFileSync(path.join(root, file), 'utf8'));
    return specs.filter((spec) => {
        const quoted = spec.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
        return new RegExp(`^\\s*(?:import|export)\\s+(?!type\\s)(?:[^;]*?\\s+from\\s+)?['"]${quoted}['"]`, 'm').test(code);
    });
}

/** Files that reach `target` other than through a dynamic `import()` or `import type`. */
export function staticImportersOfFile(root: string, target: string): string[] {
    const out: string[] = [];
    for (const f of gitFiles(root).filter((x) => /^(src|scripts)\//.test(x) && isSource(x) && x !== target)) {
        const facts = analyseModule(fs.readFileSync(path.join(root, f), 'utf8'), f);
        const toTarget = facts.specifiers.filter((spec) => {
            const res = resolveSpecifier(spec, path.join(root, f), root);
            return res.kind === 'file' && path.relative(root, res.file).split(path.sep).join('/') === target;
        });
        if (toTarget.length > 0 && staticallyImported(root, f, toTarget).length > 0) out.push(f);
    }
    return out.sort();
}

describe('GUARD: the upload client and the PDF library are loaded on demand, each from one file', () => {
    it('only the uploads hook names Uppy, and only its core and tus plugin', () => {
        expect(importersOf(REPO_ROOT, namesUppy)).toEqual({ [UPLOADS]: ['@uppy/core', '@uppy/tus'] });
    });

    it('only the PDF preview names pdf.js', () => {
        expect(importersOf(REPO_ROOT, namesPdfjs)).toEqual({ [PDF]: ['pdfjs-dist'] });
    });

    it('both load their library dynamically', () => {
        expect(staticallyImported(REPO_ROOT, UPLOADS, ['@uppy/core', '@uppy/tus'])).toEqual([]);
        expect(staticallyImported(REPO_ROOT, PDF, ['pdfjs-dist'])).toEqual([]);
    });

    it('the PDF preview is itself reached only through a dynamic import', () => {
        expect(staticImportersOfFile(REPO_ROOT, PDF)).toEqual([]);
    });
});

describe('the detectors catch planted faults (they are not vacuous)', () => {
    let dir: string;
    const write = (rel: string, body: string) => {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), body);
    };

    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-seam-'));
        execFileSync('git', ['init', '-q'], { cwd: dir, env: gitEnvFor() });
        write('src/u/hook.ts', "import type Uppy from '@uppy/core';\nexport async function load() { const m = await import('@uppy/tus'); return m as unknown as Uppy; }\n");
        write('src/u/eager.ts', "import Uppy from '@uppy/core';\nimport Dashboard from '@uppy/dashboard';\nexport { Uppy, Dashboard };\n");
        write('src/p/Pdf.tsx', "export default function Pdf() { void import('pdfjs-dist'); return null; }\n");
        write('src/p/Lazy.tsx', "import { lazy } from 'react';\nexport const P = lazy(() => import('./Pdf'));\n");
        write('src/p/Eager.tsx', "import Pdf from './Pdf';\nexport { Pdf };\n");
        // Prose is not an import.
        write('src/p/Fine.ts', "// import * as pdfjs from 'pdfjs-dist';\nexport const x = 1;\n");
    });

    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('finds every importer and what it names', () => {
        // A type-only import bundles nothing and is not counted.
        expect(importersOf(dir, namesUppy)).toEqual({ 'src/u/eager.ts': ['@uppy/core', '@uppy/dashboard'], 'src/u/hook.ts': ['@uppy/tus'] });
        expect(importersOf(dir, namesPdfjs)).toEqual({ 'src/p/Pdf.tsx': ['pdfjs-dist'] });
    });

    it('tells a static import from a dynamic or type-only one', () => {
        expect(staticallyImported(dir, 'src/u/hook.ts', ['@uppy/core', '@uppy/tus'])).toEqual([]);
        expect(staticallyImported(dir, 'src/u/eager.ts', ['@uppy/core', '@uppy/dashboard'])).toEqual(['@uppy/core', '@uppy/dashboard']);
        expect(staticImportersOfFile(dir, 'src/p/Pdf.tsx')).toEqual(['src/p/Eager.tsx']);
    });
});
