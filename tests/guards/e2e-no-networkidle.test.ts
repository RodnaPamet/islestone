/**
 * No end-to-end spec waits for an idle network (sub-phase 4.3a; owner
 * decision 441; docs/live-updates.md, "End-to-end tests").
 *
 * Since 4.3a every signed-in page holds a change-notice stream open, so the
 * network of a workspace page is never idle: `waitForLoadState('networkidle')`
 * and `waitUntil: 'networkidle'` either time out or, wrapped in `.catch`,
 * wait out their whole timeout and prove nothing. A spec waits on content
 * instead (a role, a label, `waitForHydration`, a response it names).
 *
 * The scan reads every TypeScript file under `tests/e2e/` that git lists,
 * read from the syntax tree (a comment may explain why the wait is gone).
 * It proves itself against planted fixtures in a throwaway repository.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import ts from 'typescript';

import { REPO_ROOT, gitEnvFor, gitFiles } from '../helpers/git-files';

/**
 * Every string in `text` (a literal, a template's text, an identifier spelled
 * `networkidle`) that names the idle-network wait, by line. Read from the
 * syntax tree, so a comment never counts and a regular expression never
 * confuses the scan.
 */
function idleLines(rel: string, text: string): number[] {
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const lines = new Set<number>();
    const visit = (node: ts.Node) => {
        const named =
            ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)
                ? node.text
                : ts.isIdentifier(node) || ts.isPrivateIdentifier(node)
                  ? node.text
                  : null;
        if (named !== null && /networkidle/i.test(named)) lines.add(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return [...lines].sort((a, b) => a - b);
}

/** Every `tests/e2e/**` TypeScript file at `root` naming the idle-network wait in code, with the line. */
function networkIdleWaits(root: string): string[] {
    const found: string[] = [];
    for (const rel of gitFiles(root)) {
        if (!rel.startsWith('tests/e2e/') || !/\.(ts|tsx|mts|cts)$/.test(rel)) continue;
        for (const line of idleLines(rel, fs.readFileSync(path.join(root, rel), 'utf8'))) found.push(`${rel}:${line}`);
    }
    return found;
}

describe('no end-to-end spec waits for an idle network', () => {
    it('the real tree', () => {
        expect(networkIdleWaits(REPO_ROOT)).toEqual([]);
    });

    describe('planted fixtures', () => {
        let root = '';
        beforeAll(() => {
            root = fs.mkdtempSync(path.join(os.tmpdir(), 'islestone-no-networkidle-'));
            execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnvFor() });
            const plant = (rel: string, content: string) => {
                fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
                fs.writeFileSync(path.join(root, rel), content);
            };
            plant('tests/e2e/load-state.spec.ts', "await page.waitForLoadState('networkidle');\n");
            plant('tests/e2e/goto.spec.ts', "const x = 1;\nawait page.goto('/', { waitUntil: \"networkidle\" });\n");
            plant('tests/e2e/helper.ts', 'export const idle = `networkidle`;\nconst re = /https?:\\/\\//; const state = `${re}networkidle`;\n');
            plant('tests/e2e/commented.spec.ts', "// no waitForLoadState('networkidle') here: the stream never idles\n/* networkidle */ await page.getByRole('main').waitFor();\n");
            plant('tests/unit/other.test.ts', "const reason = 'networkidle';\n");
        });
        afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

        it('finds the wait in a spec or a helper, spelled any way, and ignores comments and other folders', () => {
            expect(networkIdleWaits(root)).toEqual(['tests/e2e/goto.spec.ts:2', 'tests/e2e/helper.ts:1', 'tests/e2e/helper.ts:2', 'tests/e2e/load-state.spec.ts:1']);
        });
    });
});
