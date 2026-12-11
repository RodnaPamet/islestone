/**
 * PDFKit stays in the worker, behind one door (sub-phase 4.5c;
 * docs/porting/maps/4.5.md, "Tests", "Guards"; ADR 0007 E12: the web app
 * ships no PDF renderer and no font file).
 *
 *   1. In `src/` and `scripts/`, only files under `src/lib/pdf/` name
 *      `pdfkit` (a value import; `PDFKit.*` types are global and need none).
 *   2. Nothing the app serves reaches the renderer: no route handler, page,
 *      layout, middleware or instrumentation file, and no `'use client'`
 *      file, reaches a module under `src/lib/pdf/` or a render usecase
 *      (`usecases/checklist-record-pdf.ts`, and since 4.6g
 *      `usecases/electrical-pack-pdf-render.ts`) through any chain of value
 *      imports. The worker reaches them through the `checklist-record-pdf`
 *      and `electrical-pack-pdf` jobs alone.
 *   3. The copied helpers never name one of PDFKit's fourteen standard fonts:
 *      they cover no Cyrillic, and naming one loads its metrics from the
 *      package's own files.
 *
 * The population comes from git; each detector proves itself against a
 * planted repository. Written fresh for Islestone.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';
import { analyseModule, resolveSpecifier, SOURCE_EXTENSIONS } from '../helpers/import-graph';
import { codeOf } from '../helpers/source-blocks';

const PDF_DIR = 'src/lib/pdf/';
const RENDER_USECASES: readonly string[] = ['src/app-layer/usecases/checklist-record-pdf.ts', 'src/app-layer/usecases/electrical-pack-pdf-render.ts'];
const isSource = (f: string) => SOURCE_EXTENSIONS.some((ext) => f.endsWith(ext)) && !f.endsWith('.d.ts');

const STANDARD_FONTS = [
    'Courier',
    'Courier-Bold',
    'Courier-Oblique',
    'Courier-BoldOblique',
    'Helvetica',
    'Helvetica-Bold',
    'Helvetica-Oblique',
    'Helvetica-BoldOblique',
    'Times-Roman',
    'Times-Bold',
    'Times-Italic',
    'Times-BoldItalic',
    'Symbol',
    'ZapfDingbats',
];

/** Files in `src/` and `scripts/` that name `pdfkit`. */
export function pdfkitImporters(root: string): string[] {
    return gitFiles(root)
        .filter((f) => /^(src|scripts)\//.test(f) && isSource(f))
        .filter((f) => analyseModule(fs.readFileSync(path.join(root, f), 'utf8'), f).specifiers.some((s) => s === 'pdfkit' || s.startsWith('pdfkit/')))
        .sort();
}

/** What the app serves from: route handlers, pages, layouts, the middleware, instrumentation and every `'use client'` file. */
function appRoots(root: string, files: readonly string[]): string[] {
    return files.filter((f) => {
        if (!f.startsWith('src/') || !isSource(f)) return false;
        if (/^src\/app\/.*\/(route|page|layout|template|loading|error|not-found|default)\.tsx?$/.test(f)) return true;
        if (/^src\/app\/(route|page|layout|template|loading|error|not-found|default)\.tsx?$/.test(f)) return true;
        if (/^src\/(middleware|instrumentation|instrumentation-node|instrumentation-client)\.ts$/.test(f)) return true;
        return analyseModule(fs.readFileSync(path.join(root, f), 'utf8'), f).isClientEntry;
    });
}

/** Each forbidden module the app reaches, with one chain from a root to it. */
export function appReachesRenderer(root: string, forbidden: (rel: string) => boolean): string[] {
    const files = gitFiles(root);
    const parent = new Map<string, string | null>();
    const queue: string[] = [];
    for (const r of appRoots(root, files)) {
        parent.set(r, null);
        queue.push(r);
    }
    const hits: string[] = [];
    while (queue.length > 0) {
        const rel = queue.shift()!;
        if (forbidden(rel)) {
            const chain: string[] = [];
            for (let at: string | null | undefined = rel; at; at = parent.get(at)) chain.unshift(at);
            hits.push(chain.join(' → '));
            continue;
        }
        const facts = analyseModule(fs.readFileSync(path.join(root, rel), 'utf8'), rel);
        if (facts.isServerReference && parent.get(rel) !== null) continue;
        for (const spec of facts.specifiers) {
            const res = resolveSpecifier(spec, path.join(root, rel), root);
            if (res.kind !== 'file') continue;
            const next = path.relative(root, res.file).split(path.sep).join('/');
            if (parent.has(next) || next.startsWith('tests/')) continue;
            parent.set(next, rel);
            queue.push(next);
        }
    }
    return hits.sort();
}

const isRenderer = (rel: string) => rel.startsWith(PDF_DIR) || RENDER_USECASES.includes(rel);

/** `font('Helvetica…` and the like: a standard font named in the PDF helpers. */
export function standardFontNames(root: string): string[] {
    const out: string[] = [];
    for (const f of gitFiles(root).filter((x) => x.startsWith(PDF_DIR) && isSource(x))) {
        const code = codeOf(fs.readFileSync(path.join(root, f), 'utf8'));
        for (const name of STANDARD_FONTS) {
            if (new RegExp(`['"\`]${name}['"\`]`).test(code)) out.push(`${f}: ${name}`);
        }
    }
    return out.sort();
}

describe('GUARD: PDFKit is behind one door, in the worker', () => {
    it('only src/lib/pdf/ names pdfkit', () => {
        const importers = pdfkitImporters(REPO_ROOT);
        expect(importers.length).toBeGreaterThan(0);
        expect(importers.filter((f) => !f.startsWith(PDF_DIR))).toEqual([]);
    });

    it('nothing the app serves reaches the PDF helpers or the render usecase', () => {
        expect(appReachesRenderer(REPO_ROOT, isRenderer)).toEqual([]);
    });

    it('the worker reaches the renderers through the checklist-record-pdf and electrical-pack-pdf jobs', () => {
        const job = fs.readFileSync(path.join(REPO_ROOT, 'src/app-layer/jobs/checklist-records.ts'), 'utf8');
        expect(job).toContain("from '../usecases/checklist-record-pdf'");
        const pack = fs.readFileSync(path.join(REPO_ROOT, 'src/app-layer/jobs/electrical-pack.ts'), 'utf8');
        expect(pack).toContain("from '../usecases/electrical-pack-pdf-render'");
        const registry = fs.readFileSync(path.join(REPO_ROOT, 'src/app-layer/jobs/executor-registry.ts'), 'utf8');
        expect(registry).toContain("await import('./checklist-records')");
        expect(registry).toContain("await import('./electrical-pack')");
    });

    it('the PDF helpers never name a standard font', () => {
        expect(standardFontNames(REPO_ROOT)).toEqual([]);
    });
});

describe('the detectors catch planted faults (they are not vacuous)', () => {
    let dir: string;
    const write = (rel: string, body: string) => {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), body);
    };

    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-seam-'));
        execFileSync('git', ['init', '-q'], { cwd: dir, env: gitEnvFor() });
        write('src/lib/pdf/factory.ts', "import PDFDocument from 'pdfkit';\nexport const make = () => new PDFDocument({ font: 'x.ttf' }).font('Helvetica-Bold');\n");
        write('src/app-layer/usecases/checklist-record-pdf.ts', "import { make } from '@/lib/pdf/factory';\nexport const render = make;\n");
        write('src/app-layer/elsewhere.ts', "import PDFDocument from 'pdfkit';\nexport { PDFDocument };\n");
        write('src/app/api/x/route.ts', "import { render } from '../../../app-layer/usecases/checklist-record-pdf';\nexport const GET = render;\n");
        write('src/app/api/y/route.ts', "export const GET = () => null;\n");
        write('src/components/A.tsx', "'use client';\nimport type { make } from '@/lib/pdf/factory';\nexport type M = typeof make;\n");
    });

    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('finds a pdfkit importer outside src/lib/pdf/', () => {
        expect(pdfkitImporters(dir)).toEqual(['src/app-layer/elsewhere.ts', 'src/lib/pdf/factory.ts']);
    });

    it('finds a route that reaches the renderer, and not a type-only client import', () => {
        expect(appReachesRenderer(dir, isRenderer)).toEqual(['src/app/api/x/route.ts → src/app-layer/usecases/checklist-record-pdf.ts']);
    });

    it('finds a standard font named in the helpers', () => {
        expect(standardFontNames(dir)).toEqual(['src/lib/pdf/factory.ts: Helvetica-Bold']);
    });
});
