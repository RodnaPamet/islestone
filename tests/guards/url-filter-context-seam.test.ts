/**
 * A list whose filters live in the address reads them through one seam,
 * `useUrlFilterContext` (`src/lib/filters/use-url-filter-context.ts`, issue
 * #126).
 *
 * The mirrored `useFilterContext` takes its first state from
 * `window.location.search`, which on a client-side navigation still shows
 * the page being left. The seam hands it the router's parameters instead.
 * So in Islestone's own `src/`, only the seam calls `useFilterContext` with
 * the address in play: any other call must pass `syncUrl: false` as a
 * literal (the default is `true`).
 *
 * Population: Islestone's own `src/` TypeScript from git (mirrored files are
 * upstream's). Calls are found on the TypeScript AST. The detector proves
 * itself on a planted repository.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import * as ts from 'typescript';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';

const SEAM = 'src/lib/filters/use-url-filter-context.ts';

function ownSources(root: string): string[] {
    const mirrorFile = path.join(root, 'ui-mirror.json');
    const mirrored = fs.existsSync(mirrorFile)
        ? new Set(Object.keys((JSON.parse(fs.readFileSync(mirrorFile, 'utf8')) as { files?: object }).files ?? {}))
        : new Set<string>();
    return gitFiles(root).filter((rel) => rel.startsWith('src/') && /\.tsx?$/.test(rel) && !rel.endsWith('.d.ts') && !mirrored.has(rel));
}

/** Whether the call's options are an object literal saying `syncUrl: false`. */
function turnsUrlSyncOff(call: ts.CallExpression): boolean {
    const options = call.arguments[2];
    if (!options || !ts.isObjectLiteralExpression(options)) return false;
    return options.properties.some(
        (p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'syncUrl' && p.initializer.kind === ts.SyntaxKind.FalseKeyword,
    );
}

/** `file:line` of every `useFilterContext(…)` call that may read the address, outside the seam. */
function addressReadingCalls(root: string): string[] {
    const found: string[] = [];
    for (const rel of ownSources(root)) {
        if (rel === SEAM) continue;
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
        const visit = (node: ts.Node): void => {
            if (ts.isCallExpression(node)) {
                const callee = node.expression;
                const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
                if (name === 'useFilterContext' && !turnsUrlSyncOff(node)) {
                    found.push(`${rel}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(sf);
    }
    return found;
}

function seamCallers(root: string): string[] {
    return ownSources(root).filter((rel) => rel !== SEAM && /\buseUrlFilterContext\(/.test(fs.readFileSync(path.join(root, rel), 'utf8')));
}

describe('filters kept in the address, in this repository', () => {
    it('only the seam calls useFilterContext with the address in play', () => {
        expect(addressReadingCalls(REPO_ROOT)).toEqual([]);
    });

    it('the seam is used (the population is not empty)', () => {
        expect(seamCallers(REPO_ROOT)).toEqual(
            expect.arrayContaining([
                'src/components/goals/RoadmapPageView.tsx',
                'src/components/work-items/use-work-item-filter-context.ts',
                'src/components/workload/WorkloadView.tsx',
            ]),
        );
        expect(fs.readFileSync(path.join(REPO_ROOT, SEAM), 'utf8')).toMatch(/useFilterContext\(filters, filterKeys, \{ syncUrl: true, initialState \}\)/);
    });
});

describe('the detector, against a planted repository', () => {
    let root: string;

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'islestone-url-filter-seam-'));
        execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnvFor() });
        const plant: Record<string, string> = {
            'ui-mirror.json': JSON.stringify({ files: { 'src/components/ui/mirrored.tsx': 'x' } }),
            'src/components/ui/mirrored.tsx': 'useFilterContext(a, b);\n',
            [SEAM]: 'useFilterContext(filters, filterKeys, { syncUrl: true, initialState });\n',
            'src/a.tsx': 'const ctx = useFilterContext(defs, keys);\n',
            'src/b.tsx': 'const ctx = useFilterContext(defs, keys, { syncUrl: true });\n',
            'src/c.ts': 'const ctx = filter.useFilterContext(defs, keys, options);\n',
            'src/d.tsx': 'const ctx = useFilterContext(defs, keys, { syncUrl: flag });\n',
            'src/ok.tsx':
                '// useFilterContext(defs, keys) in prose\nconst s = "useFilterContext(a, b)";\n' +
                'const ctx = useFilterContext(defs, keys, { syncUrl: false });\nconst url = useUrlFilterContext(defs, keys);\n',
        };
        for (const [rel, content] of Object.entries(plant)) {
            fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
            fs.writeFileSync(path.join(root, rel), content);
        }
    });

    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    it('finds each call that may read the address, not prose, strings, the seam, a mirror or one with syncUrl off', () => {
        expect(addressReadingCalls(root)).toEqual(['src/a.tsx:1', 'src/b.tsx:1', 'src/c.ts:1', 'src/d.tsx:1']);
        expect(seamCallers(root)).toEqual(['src/ok.tsx']);
    });
});
