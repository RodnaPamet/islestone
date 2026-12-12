/**
 * React Flow has one door (sub-phase 5.1c; docs/porting/maps/5.1.md,
 * "Third-party packages"; owner decision 613):
 *
 *   1. In `src/` and `scripts/`, only `src/components/automations/AutomationFlowBuilder.tsx`
 *      imports `@xyflow/*` (its stylesheet included); a type-only import is
 *      not an import.
 *   2. The flow view is reached only through `next/dynamic` with
 *      `ssr: false`, from `RuleFlowView.tsx`: no static value import of it
 *      anywhere, so React Flow is never in a route's first load
 *      (`scripts/first-load-js.mjs` checks the built result too).
 *   3. The rule graph (`src/lib/automation/rule-graph.ts`, which imports
 *      dagre) is imported by the flow view alone, so dagre rides the same
 *      on-demand chunk.
 *   4. React Flow's attribution stays visible: no code in `src/` names
 *      `proOptions` or `hideAttribution` (comments aside).
 *
 * The population comes from git; the detectors prove themselves against a
 * planted repository. Written fresh for Islestone, on the shape of
 * `canvas-editor-single-seam.test.ts`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';
import { analyseModule, resolveSpecifier, SOURCE_EXTENSIONS } from '../helpers/import-graph';
import { codeOf } from '../helpers/source-blocks';

const FLOW = 'src/components/automations/AutomationFlowBuilder.tsx';
const LOADER = 'src/components/automations/RuleFlowView.tsx';
const GRAPH = 'src/lib/automation/rule-graph.ts';

const isSource = (f: string) => SOURCE_EXTENSIONS.some((ext) => f.endsWith(ext)) && !f.endsWith('.d.ts');
const namesXyflow = (spec: string) => spec.startsWith('@xyflow/');
const inScope = (f: string) => /^(src|scripts)\//.test(f) && isSource(f);

/** Files in `src/` and `scripts/` other than `door` that import `@xyflow/*`. */
export function xyflowImporters(root: string, door: string): string[] {
    return gitFiles(root)
        .filter((f) => inScope(f) && f !== door)
        .filter((f) => analyseModule(fs.readFileSync(path.join(root, f), 'utf8'), f).specifiers.some(namesXyflow))
        .sort();
}

/** Files that import `target` (resolved), each with whether it only does so through `import()` or `import type`. */
export function importersOf(root: string, target: string): { file: string; dynamic: boolean }[] {
    const out: { file: string; dynamic: boolean }[] = [];
    for (const f of gitFiles(root).filter((x) => inScope(x) && x !== target)) {
        const source = fs.readFileSync(path.join(root, f), 'utf8');
        const toTarget = analyseModule(source, f).specifiers.filter((spec) => {
            const res = resolveSpecifier(spec, path.join(root, f), root);
            return res.kind === 'file' && path.relative(root, res.file).split(path.sep).join('/') === target;
        });
        if (toTarget.length === 0) continue;
        const code = codeOf(source);
        const statically = toTarget.some((spec) => {
            const quoted = spec.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
            return new RegExp(`^\\s*(?:import|export)\\s+(?!type\\s)(?:[^;]*?\\s+from\\s+)?['"]${quoted}['"]`, 'm').test(code);
        });
        out.push({ file: f, dynamic: !statically });
    }
    return out.sort((a, b) => (a.file < b.file ? -1 : 1));
}

/** Source files in `src/` whose code (comments and strings aside) names the attribution's switch. */
export function attributionHiders(root: string): string[] {
    return gitFiles(root)
        .filter((f) => f.startsWith('src/') && isSource(f))
        .filter((f) => /\b(?:proOptions|hideAttribution)\b/.test(codeOf(fs.readFileSync(path.join(root, f), 'utf8'))))
        .sort();
}

describe('GUARD: React Flow has one door, loaded on demand, its attribution visible', () => {
    it('the flow view imports React Flow and its stylesheet (the population is real)', () => {
        const specs = analyseModule(fs.readFileSync(path.join(REPO_ROOT, FLOW), 'utf8'), FLOW).specifiers;
        expect(specs).toEqual(expect.arrayContaining(['@xyflow/react', '@xyflow/react/dist/style.css', '@/lib/automation/rule-graph']));
    });

    it('no other file in src/ or scripts/ imports @xyflow/*', () => {
        expect(xyflowImporters(REPO_ROOT, FLOW)).toEqual([]);
    });

    it('the flow view is loaded only through next/dynamic, by RuleFlowView', () => {
        expect(importersOf(REPO_ROOT, FLOW)).toEqual([{ file: LOADER, dynamic: true }]);
        const body = codeOf(fs.readFileSync(path.join(REPO_ROOT, LOADER), 'utf8'));
        expect(body).toMatch(/dynamic\(\s*\(\)\s*=>\s*import\(\s*'\.\/AutomationFlowBuilder'\s*\)\s*,\s*\{\s*ssr:\s*false/);
    });

    it('the rule graph, and dagre with it, is imported by the flow view alone', () => {
        expect(importersOf(REPO_ROOT, GRAPH)).toEqual([{ file: FLOW, dynamic: false }]);
    });

    it('nothing in src/ hides the attribution (decision 613)', () => {
        expect(attributionHiders(REPO_ROOT)).toEqual([]);
    });
});

describe('the detectors catch planted faults (they are not vacuous)', () => {
    let dir: string;
    const write = (rel: string, body: string) => {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), body);
    };

    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-seam-'));
        execFileSync('git', ['init', '-q'], { cwd: dir, env: gitEnvFor() });
        write('src/a/Flow.tsx', "'use client';\nimport '@xyflow/react/dist/style.css';\nimport { ReactFlow } from '@xyflow/react';\nexport default ReactFlow;\n");
        write('src/a/Loader.tsx', "import dynamic from 'next/dynamic';\nconst F = dynamic(() => import('./Flow'), { ssr: false });\nexport { F };\n");
        write('src/a/Typed.tsx', "import type F from './Flow';\nexport type T = typeof F;\n");
        write('src/a/Eager.tsx', "import Flow from './Flow';\nexport { Flow };\n");
        write('src/b/Other.ts', "import { MarkerType } from '@xyflow/react';\nexport { MarkerType };\n");
        write('src/b/Style.ts', "import '@xyflow/system/dist/style.css';\n");
        write('src/b/Hide.tsx', "export const p = { proOptions: { hideAttribution: true } };\n");
        // Prose and a type-only import are not imports or switches.
        write('src/b/Fine.ts', "// import { ReactFlow } from '@xyflow/react'; proOptions\nimport type { Edge } from '@xyflow/react';\nexport type E = Edge;\n");
    });

    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('finds every importer but the door, side-effect CSS included', () => {
        expect(xyflowImporters(dir, 'src/a/Flow.tsx')).toEqual(['src/b/Other.ts', 'src/b/Style.ts']);
    });

    it('tells a dynamic or type-only use from a static import', () => {
        expect(importersOf(dir, 'src/a/Flow.tsx')).toEqual([
            { file: 'src/a/Eager.tsx', dynamic: false },
            { file: 'src/a/Loader.tsx', dynamic: true },
        ]);
    });

    it('finds code that hides the attribution, not prose', () => {
        expect(attributionHiders(dir)).toEqual(['src/b/Hide.tsx']);
    });
});
