/**
 * The canvas editor is the one door to tldraw (sub-phase 4.2a; the 4.2 map's
 * "The dynamic import and the bundle"; `docs/canvas.md`):
 *
 *   1. In `src/` and `scripts/`, only `src/components/canvas/CanvasEditor.tsx`
 *      imports `tldraw`, `@tldraw/*` or tldraw's stylesheet (any specifier
 *      that names the package, a side-effect CSS import included).
 *   2. The adapter is reached only through `next/dynamic` (from the canvas
 *      body and, since 4.2d, the versions view): every file that
 *      names it does so with `import('./CanvasEditor')` (or `import type`),
 *      never a static value import, so tldraw is never in a route's first
 *      load (`scripts/first-load-js.mjs` checks the built result too).
 *   3. Nothing the worker, scheduler, healthcheck or collaboration server
 *      bundles reaches tldraw or the adapter: the walk from their entry points
 *      follows every bundled edge, client modules included (esbuild bundles
 *      what a file imports whatever its directive says).
 *
 * The population comes from git; the detectors prove themselves against a
 * planted repository. Written fresh for Islestone; inflect-compliance's
 * `canvas-editor-stays-inside-its-module.test.ts` held the same idea for its
 * process canvas (pattern only, PROVENANCE.md).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';
import { analyseModule, resolveSpecifier, SOURCE_EXTENSIONS } from '../helpers/import-graph';
import { codeOf } from '../helpers/source-blocks';

const ADAPTER = 'src/components/canvas/CanvasEditor.tsx';
const WORKER_ENTRIES = ['scripts/worker.ts', 'scripts/scheduler.ts', 'scripts/worker-healthcheck.ts', 'scripts/collab.ts'];

const isSource = (f: string) => SOURCE_EXTENSIONS.some((ext) => f.endsWith(ext)) && !f.endsWith('.d.ts');
const namesTldraw = (spec: string) => spec === 'tldraw' || spec.startsWith('tldraw/') || spec.startsWith('@tldraw/');

/** Files in `src/` and `scripts/` other than the adapter that import tldraw. */
export function tldrawImporters(root: string, adapter: string): string[] {
    return gitFiles(root)
        .filter((f) => /^(src|scripts)\//.test(f) && isSource(f) && f !== adapter)
        .filter((f) => analyseModule(fs.readFileSync(path.join(root, f), 'utf8'), f).specifiers.some(namesTldraw))
        .sort();
}

/** Files that name the adapter other than through a dynamic `import()` or `import type`. */
export function staticAdapterImporters(root: string, adapter: string): { file: string; dynamic: boolean }[] {
    const out: { file: string; dynamic: boolean }[] = [];
    for (const f of gitFiles(root).filter((x) => /^(src|scripts)\//.test(x) && isSource(x) && x !== adapter)) {
        const source = fs.readFileSync(path.join(root, f), 'utf8');
        const facts = analyseModule(source, f);
        const toAdapter = facts.specifiers.filter((spec) => {
            const res = resolveSpecifier(spec, path.join(root, f), root);
            return res.kind === 'file' && path.relative(root, res.file).split(path.sep).join('/') === adapter;
        });
        if (toAdapter.length === 0) continue;
        const code = codeOf(source);
        const statically = toAdapter.some((spec) => {
            const quoted = spec.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
            return new RegExp(`^\\s*(?:import|export)\\s+(?!type\\s)(?:[^;]*?\\s+from\\s+)?['"]${quoted}['"]`, 'm').test(code);
        });
        out.push({ file: f, dynamic: !statically });
    }
    return out.sort((a, b) => (a.file < b.file ? -1 : 1));
}

/** From `entries`, every bundled edge; the chains that reach tldraw or the adapter. */
export function workerReach(root: string, entries: readonly string[], adapter: string): { reached: Set<string>; findings: string[] } {
    const reached = new Set<string>();
    const findings: string[] = [];
    const stack = entries.map((e) => ({ file: e, chain: [e] }));
    while (stack.length > 0) {
        const { file, chain } = stack.pop()!;
        if (reached.has(file)) continue;
        reached.add(file);
        if (file === adapter) {
            findings.push(`reaches the canvas editor: ${chain.join(' -> ')}`);
            continue;
        }
        const facts = analyseModule(fs.readFileSync(path.join(root, file), 'utf8'), file);
        for (const spec of facts.specifiers) {
            if (namesTldraw(spec)) {
                findings.push(`imports ${spec}: ${chain.join(' -> ')}`);
                continue;
            }
            const res = resolveSpecifier(spec, path.join(root, file), root);
            if (res.kind !== 'file') continue;
            const rel = path.relative(root, res.file).split(path.sep).join('/');
            if (!isSource(rel)) continue;
            stack.push({ file: rel, chain: [...chain, rel] });
        }
    }
    return { reached, findings };
}

describe('GUARD: the canvas editor is the one door to tldraw', () => {
    it('the adapter imports tldraw and its stylesheet (the population is real)', () => {
        const specs = analyseModule(fs.readFileSync(path.join(REPO_ROOT, ADAPTER), 'utf8'), ADAPTER).specifiers;
        expect(specs).toEqual(expect.arrayContaining(['tldraw', 'tldraw/tldraw.css', '@tldraw/assets/selfHosted']));
    });

    it('no other file in src/ or scripts/ imports tldraw', () => {
        expect(tldrawImporters(REPO_ROOT, ADAPTER)).toEqual([]);
    });

    it('the adapter is loaded only through next/dynamic, by the canvas body and the versions view (4.2d)', () => {
        expect(staticAdapterImporters(REPO_ROOT, ADAPTER)).toEqual([
            { file: 'src/components/canvas/CanvasBody.tsx', dynamic: true },
            { file: 'src/components/canvas/CanvasVersionView.tsx', dynamic: true },
        ]);
        for (const file of ['src/components/canvas/CanvasBody.tsx', 'src/components/canvas/CanvasVersionView.tsx']) {
            const body = codeOf(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
            expect(body).toMatch(/dynamic\(\s*\(\)\s*=>\s*import\(\s*'\.\/CanvasEditor'\s*\)\s*,\s*\{\s*ssr:\s*false/);
        }
    });

    it('nothing the worker or the collaboration server bundles reaches tldraw', () => {
        const listed = new Set(gitFiles(REPO_ROOT));
        expect(WORKER_ENTRIES.filter((e) => !listed.has(e))).toEqual([]);
        const { reached, findings } = workerReach(REPO_ROOT, WORKER_ENTRIES, ADAPTER);
        expect(reached.size).toBeGreaterThan(50);
        expect(findings).toEqual([]);
    });
});

describe('the detectors catch planted faults (they are not vacuous)', () => {
    let dir: string;
    const write = (rel: string, body: string) => {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), body);
    };

    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-seam-'));
        execFileSync('git', ['init', '-q'], { cwd: dir, env: gitEnvFor() });
        write('src/c/Editor.tsx', "'use client';\nimport 'tldraw/tldraw.css';\nimport { Tldraw } from 'tldraw';\nexport default Tldraw;\n");
        write('src/c/Body.tsx', "import dynamic from 'next/dynamic';\nconst E = dynamic(() => import('./Editor'), { ssr: false });\nexport { E };\n");
        write('src/c/Typed.tsx', "import type E from './Editor';\nexport type T = typeof E;\n");
        write('src/c/Eager.tsx', "import Editor from './Editor';\nexport { Editor };\n");
        write('src/other/Shape.ts', "import { createShapeId } from '@tldraw/editor';\nexport { createShapeId };\n");
        write('src/other/Style.ts', "import 'tldraw/tldraw.css';\n");
        // Prose and a type-only import are not imports of tldraw.
        write('src/other/Fine.ts', "// import { Tldraw } from 'tldraw';\nimport type { Editor } from 'tldraw';\nexport type E = Editor;\n");
        write('scripts/worker.ts', "import '../src/jobs/job';\n");
        write('src/jobs/job.ts', "export async function run() { return import('../c/Body'); }\n");
    });

    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('finds every importer but the adapter, side-effect CSS included', () => {
        expect(tldrawImporters(dir, 'src/c/Editor.tsx')).toEqual(['src/other/Shape.ts', 'src/other/Style.ts']);
    });

    it('tells a dynamic or type-only use from a static import of the adapter', () => {
        expect(staticAdapterImporters(dir, 'src/c/Editor.tsx')).toEqual([
            { file: 'src/c/Body.tsx', dynamic: true },
            { file: 'src/c/Eager.tsx', dynamic: false },
        ]);
    });

    it('walks into client modules and lazy imports from the worker', () => {
        const { findings } = workerReach(dir, ['scripts/worker.ts'], 'src/c/Editor.tsx');
        expect(findings).toEqual(['reaches the canvas editor: scripts/worker.ts -> src/jobs/job.ts -> src/c/Body.tsx -> src/c/Editor.tsx']);
    });
});
