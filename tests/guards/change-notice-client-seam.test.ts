/**
 * The change-notice stream has one client seam (sub-phase 4.3a; ADR 0005 §4
 * as amended for 4.3; owner decisions 424 and 426).
 *
 *   1. `src/components/live/change-notice-stream.ts` is the only file under
 *      `src/` that constructs an `EventSource`: one stream per tab, opened by
 *      `LiveUpdatesProvider`. A component hears notices through
 *      `useChangeNotices`; nothing opens a second stream (the bell's own
 *      stream was retired with the in-process bus).
 *   2. Only `src/components/live/live-updates.tsx` reaches the stream client,
 *      and only through a dynamic `import()` or `import type`: the client is
 *      loaded on demand, so no page's first load carries it.
 *   3. Nothing names the retired bell stream (`/notifications/stream`).
 *
 * The population comes from git; the detectors prove themselves against a
 * planted repository.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import ts from 'typescript';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';

const CLIENT = 'src/components/live/change-notice-stream.ts';
const PROVIDER = 'src/components/live/live-updates.tsx';

function sources(root: string): string[] {
    return gitFiles(root).filter((rel) => rel.startsWith('src/') && /\.(tsx?|mjs|js)$/.test(rel));
}

function parse(root: string, rel: string): ts.SourceFile {
    return ts.createSourceFile(rel, fs.readFileSync(path.join(root, rel), 'utf8'), ts.ScriptTarget.Latest, true);
}

/** Files that construct an `EventSource` (`new EventSource(…)`, `new globalThis.EventSource(…)`, `new window.EventSource(…)`). */
function eventSourceConstructors(root: string): string[] {
    return sources(root).filter((rel) => {
        const sf = parse(root, rel);
        let found = false;
        const visit = (node: ts.Node) => {
            if (ts.isNewExpression(node) && /(^|\.)EventSource$/.test(node.expression.getText(sf))) found = true;
            ts.forEachChild(node, visit);
        };
        visit(sf);
        return found;
    });
}

/**
 * Files that reach `EventSource` as a value at all (an alias such as
 * `const ES = globalThis.EventSource` would hide a construction from the
 * detector above). Type positions do not count.
 */
function eventSourceValueReferences(root: string): string[] {
    return sources(root).filter((rel) => {
        const sf = parse(root, rel);
        let found = false;
        const visit = (node: ts.Node) => {
            if (ts.isTypeNode(node)) return;
            if (ts.isIdentifier(node) && node.text === 'EventSource') {
                const parent = node.parent;
                const isTypeName = parent && (ts.isTypeReferenceNode(parent) || ts.isExpressionWithTypeArguments(parent) || ts.isImportSpecifier(parent));
                const isOwnName = parent && (ts.isPropertySignature(parent) || ts.isPropertyDeclaration(parent)) && parent.name === node;
                if (!isTypeName && !isOwnName) found = true;
            }
            ts.forEachChild(node, visit);
        };
        visit(sf);
        return found;
    });
}

/** The repository path a module specifier names, if it names one under `src/`. */
function resolveSpecifier(fromRel: string, spec: string): string | null {
    if (spec.startsWith('@/')) return `src/${spec.slice(2)}`;
    if (spec.startsWith('.')) return path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
    return null;
}

/** Static (value) imports of the stream client, as `file`, and every file that reaches it at all. */
function streamClientImports(root: string): { staticImporters: string[]; reachers: string[] } {
    const staticImporters: string[] = [];
    const reachers: string[] = [];
    const target = CLIENT.replace(/\.ts$/, '');
    for (const rel of sources(root)) {
        const names = (spec: string) => resolveSpecifier(rel, spec) === target;
        if (rel === CLIENT) continue;
        const sf = parse(root, rel);
        let reaches = false;
        let staticValue = false;
        const visit = (node: ts.Node) => {
            if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && names(node.moduleSpecifier.text)) {
                reaches = true;
                const typeOnly = ts.isImportDeclaration(node) ? Boolean(node.importClause?.isTypeOnly) : node.isTypeOnly;
                if (!typeOnly) staticValue = true;
            }
            if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
                const arg = node.arguments[0];
                if (arg && ts.isStringLiteral(arg) && names(arg.text)) reaches = true;
            }
            if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal) && names(node.argument.literal.text)) reaches = true;
            ts.forEachChild(node, visit);
        };
        visit(sf);
        if (reaches) reachers.push(rel);
        if (staticValue) staticImporters.push(rel);
    }
    return { staticImporters, reachers };
}

/** Files that name the retired bell stream route. */
function retiredStreamNamers(root: string): string[] {
    return sources(root).filter((rel) => /notifications\/stream\b/.test(fs.readFileSync(path.join(root, rel), 'utf8')));
}

describe('the change-notice client seam', () => {
    it('only the stream client constructs an EventSource', () => {
        expect(eventSourceConstructors(REPO_ROOT)).toEqual([CLIENT]);
        // The provider only asks whether the browser has one.
        expect(eventSourceValueReferences(REPO_ROOT)).toEqual([CLIENT, PROVIDER]);
    });

    it('only the provider reaches the stream client, on demand', () => {
        const { staticImporters, reachers } = streamClientImports(REPO_ROOT);
        expect(staticImporters).toEqual([]);
        expect(reachers).toEqual([PROVIDER]);
        // The on-demand load itself, so the check above is not passing because
        // the provider stopped loading the client at all.
        expect(fs.readFileSync(path.join(REPO_ROOT, PROVIDER), 'utf8')).toMatch(/await import\('\.\/change-notice-stream'\)/);
    });

    it('nothing names the retired bell stream', () => {
        expect(retiredStreamNamers(REPO_ROOT)).toEqual([]);
    });
});

describe('the detectors, against a planted repository', () => {
    let root: string;

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'islestone-notice-client-seam-'));
        execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnvFor() });
        const plant = (rel: string, content: string) => {
            fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
            fs.writeFileSync(path.join(root, rel), content);
        };
        plant(CLIENT, 'export function open(url: string) { return new EventSource(url); }\n');
        plant(PROVIDER, "import type { X } from './change-notice-stream';\nexport const load = async () => (await import('./change-notice-stream')).open;\n");
        plant('src/components/layout/bell.tsx', "export const s = new window.EventSource('/api/t/acme/notifications/stream');\n");
        plant('src/components/work-items/data/eager.ts', "import { open } from '@/components/live/change-notice-stream';\nexport const o = open;\n");
        plant('src/components/x/typed.ts', "export type O = typeof import('../live/change-notice-stream');\n");
        plant('src/components/x/alias.ts', "const ES = globalThis.EventSource;\nexport type T = EventSource;\nexport const s = new ES('/x');\n");
        plant('src/app-layer/usecases/change-notice-stream.ts', 'export const server = 1;\n');
        plant('src/app/route.ts', "import { server } from '../app-layer/usecases/change-notice-stream';\nexport const s = server;\n");
    });

    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    it('flags a second EventSource, however it is reached', () => {
        expect(eventSourceConstructors(root)).toEqual(['src/components/layout/bell.tsx', CLIENT]);
        expect(eventSourceValueReferences(root)).toEqual(['src/components/layout/bell.tsx', CLIENT, 'src/components/x/alias.ts']);
    });

    it('flags a static import of the client and every file that reaches it', () => {
        expect(streamClientImports(root)).toEqual({
            staticImporters: ['src/components/work-items/data/eager.ts'],
            reachers: [PROVIDER, 'src/components/work-items/data/eager.ts', 'src/components/x/typed.ts'],
        });
    });

    it('flags the retired stream route', () => {
        expect(retiredStreamNamers(root)).toEqual(['src/components/layout/bell.tsx']);
    });
});
