/**
 * A page's versions have one writer each way (sub-phase 4.1e; docs/pages.md,
 * "Versions"; ADR 0015 §4; owner decisions 348 and 349):
 *
 *   1. Only `PageVersionRepository` names `PageVersion` in SQL or uses its
 *      Prisma delegate under `src/`.
 *   2. `PageVersionRepository.insert` is called by one function,
 *      `writePlannedVersions` (`src/app-layer/usecases/page-collaboration.ts`),
 *      which only the two store paths call, `storePageContent` and (4.2d,
 *      decision 395) `storeCanvasContent`, each in the store's own
 *      transaction: a save and a restore reach it only through the
 *      collaboration server's private port (decision 361), so the version
 *      holds what the live document held.
 *   3. `PageVersionRepository.deleteAutomatic` is called by one function,
 *      the compaction (`compactWorkspacePageVersions`); nothing else deletes
 *      a version (the trigger `page_version_write_once` refuses every delete
 *      but an automatic version's and a cascade's).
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

const SEAM = 'src/app-layer/repositories/PageVersionRepository.ts';

function sources(root: string): string[] {
    return gitFiles(root).filter((rel) => rel.startsWith('src/') && /\.tsx?$/.test(rel));
}

/** Files that reach the table, other than the repository. */
function tableTouchers(root: string): string[] {
    return sources(root)
        .filter((rel) => rel !== SEAM)
        .filter((rel) => {
            const src = fs.readFileSync(path.join(root, rel), 'utf8');
            return /"PageVersion"/.test(src) || /\.pageVersion\b/.test(src);
        });
}

function enclosingFunction(node: ts.Node): string | null {
    for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
        if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
    }
    return null;
}

/** `file#function` of every call of `PageVersionRepository.<method>`. */
function callersOf(root: string, method: string): string[] {
    const out: string[] = [];
    const pattern = new RegExp(`PageVersionRepository\\.${method}$`);
    for (const rel of sources(root).filter((r) => r !== SEAM)) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        if (!text.includes('PageVersionRepository')) continue;
        const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
        const visit = (node: ts.Node) => {
            if (ts.isCallExpression(node) && pattern.test(node.expression.getText(sf))) out.push(`${rel}#${enclosingFunction(node) ?? '<top level>'}`);
            ts.forEachChild(node, visit);
        };
        visit(sf);
    }
    return out.sort();
}

/** `file#function` of every call of the plain function `name` under `src/`. */
function callersOfFunction(root: string, name: string): string[] {
    const out: string[] = [];
    for (const rel of sources(root)) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        if (!text.includes(name)) continue;
        const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
        const visit = (node: ts.Node) => {
            if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) out.push(`${rel}#${enclosingFunction(node) ?? '<top level>'}`);
            ts.forEachChild(node, visit);
        };
        visit(sf);
    }
    return out.sort();
}

describe("a page's versions — one writer each way", () => {
    it('only the repository reaches the table', () => {
        expect(tableTouchers(REPO_ROOT)).toEqual([]);
    });

    it('only the store path inserts a version', () => {
        expect(callersOf(REPO_ROOT, 'insert')).toEqual(['src/app-layer/usecases/page-collaboration.ts#writePlannedVersions']);
        expect(callersOfFunction(REPO_ROOT, 'writePlannedVersions')).toEqual([
            'src/app-layer/usecases/page-collaboration.ts#storeCanvasContent',
            'src/app-layer/usecases/page-collaboration.ts#storePageContent',
        ]);
    });

    it('only the compaction deletes one', () => {
        expect(callersOf(REPO_ROOT, 'deleteAutomatic')).toEqual(['src/app-layer/usecases/page-version-compaction.ts#compactWorkspacePageVersions']);
    });
});

describe('the detectors, against a planted repository', () => {
    let root: string;

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'islestone-page-version-seam-'));
        execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnvFor() });
        const plant = (rel: string, content: string) => {
            fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
            fs.writeFileSync(path.join(root, rel), content);
        };
        plant(SEAM, 'export class PageVersionRepository {\n    static async insert(db) { return db.pageVersion.create({}); }\n}\n');
        plant('src/app-layer/usecases/page-version.ts', 'export async function saveFast(db) {\n    await PageVersionRepository.insert(db, {}, "p", 0, []);\n}\n');
        plant('src/app-layer/jobs/sweep.ts', 'export async function wipe(db) {\n    await PageVersionRepository.deleteAutomatic(db, {}, "p", []);\n}\n');
        plant('src/app-layer/usecases/import.ts', 'export async function importPages(db) {\n    await writePlannedVersions(db, {}, {});\n}\n');
        plant('src/app/api/sneaky/route.ts', 'export const q = Prisma.sql`DELETE FROM "PageVersion"`;\n');
    });

    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    it('flags SQL against the table elsewhere', () => {
        expect(tableTouchers(root)).toEqual(['src/app/api/sneaky/route.ts']);
    });

    it('flags a second inserter and a second deleter', () => {
        expect(callersOf(root, 'insert')).toEqual(['src/app-layer/usecases/page-version.ts#saveFast']);
        expect(callersOf(root, 'deleteAutomatic')).toEqual(['src/app-layer/jobs/sweep.ts#wipe']);
        expect(callersOfFunction(root, 'writePlannedVersions')).toEqual(['src/app-layer/usecases/import.ts#importPages']);
    });
});
