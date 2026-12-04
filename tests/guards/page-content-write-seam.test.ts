/**
 * A page's content has one writer (sub-phase 4.1b; ADR 0005 §6.6 and §8;
 * ADR 0015 §2): the collaboration server's store path.
 *
 *   1. Only `PageContentRepository` (the store) and `PageRepository` (a
 *      page's create, which writes the row empty) name `PageContent` in SQL
 *      or use its Prisma delegate under `src/` (the scale seed writes its own
 *      database's rows in bulk).
 *   2. `PageRepository` only creates the row (`pageContent.create`), never
 *      updates, upserts or deletes it.
 *   3. `PageContentRepository.store` is called by two functions,
 *      `storePageContent` and, for a canvas (4.2b), `storeCanvasContent`
 *      (`src/app-layer/usecases/page-collaboration.ts`), which only the
 *      collaboration server calls, from its store hook; so no route, job or
 *      usecase writes a page's state or projections (a restore goes through
 *      the server's private port, decision 361).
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

const SEAM = 'src/app-layer/repositories/PageContentRepository.ts';
const CREATOR = 'src/app-layer/repositories/PageRepository.ts';

function sources(root: string): string[] {
    // `src/` only: the scale seed (`scripts/seed-scale/`) writes content rows in bulk into its own database.
    return gitFiles(root).filter((rel) => rel.startsWith('src/') && /\.tsx?$/.test(rel));
}

/** Files that reach the table, other than the seam and the creator. */
function tableTouchers(root: string): string[] {
    return sources(root)
        .filter((rel) => rel !== SEAM && rel !== CREATOR)
        .filter((rel) => {
            const src = fs.readFileSync(path.join(root, rel), 'utf8');
            return /"PageContent"/.test(src) || /\.pageContent\b/.test(src);
        });
}

/** What the creator does with the delegate: anything but `create` is a finding. */
function creatorWrites(root: string): string[] {
    const file = path.join(root, CREATOR);
    if (!fs.existsSync(file)) return [];
    const src = fs.readFileSync(file, 'utf8');
    const ops = [...src.matchAll(/\.pageContent\.(\w+)/g)].map((m) => m[1]!);
    const raw = /"PageContent"/.test(src) ? ['raw SQL'] : [];
    return [...ops.filter((op) => op !== 'create'), ...raw].sort();
}

function enclosingFunction(node: ts.Node): string | null {
    for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
        if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
    }
    return null;
}

/** `file#function` of every call of `PageContentRepository.store`. */
function storeCallers(root: string): string[] {
    const out: string[] = [];
    for (const rel of sources(root).filter((r) => r !== SEAM)) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        if (!text.includes('PageContentRepository')) continue;
        const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
        const visit = (node: ts.Node) => {
            if (ts.isCallExpression(node) && /PageContentRepository\.store$/.test(node.expression.getText(sf))) out.push(`${rel}#${enclosingFunction(node) ?? '<top level>'}`);
            ts.forEachChild(node, visit);
        };
        visit(sf);
    }
    return out.sort();
}

describe("a page's content — one writer", () => {
    it('only the store and the create reach the table', () => {
        expect(tableTouchers(REPO_ROOT)).toEqual([]);
    });

    it('a page create writes the row empty and nothing else', () => {
        expect(creatorWrites(REPO_ROOT)).toEqual([]);
    });

    it('only storePageContent and storeCanvasContent store, and only the collaboration server calls them', () => {
        expect(storeCallers(REPO_ROOT)).toEqual([
            'src/app-layer/usecases/page-collaboration.ts#storeCanvasContent',
            'src/app-layer/usecases/page-collaboration.ts#storePageContent',
        ]);
        for (const fn of ['storePageContent', 'storeCanvasContent']) {
            const callers = sources(REPO_ROOT).filter((rel) => {
                const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
                return new RegExp(`\\b${fn}\\(`).test(src) && rel !== 'src/app-layer/usecases/page-collaboration.ts';
            });
            expect({ fn, callers }).toEqual({ fn, callers: ['src/collab/server.ts'] });
        }
    });
});

describe('the detectors, against a planted repository', () => {
    let root: string;

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'islestone-page-content-seam-'));
        execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnvFor() });
        const plant = (rel: string, content: string) => {
            fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
            fs.writeFileSync(path.join(root, rel), content);
        };
        plant(SEAM, 'export class PageContentRepository {\n    static async store(db) { return db.pageContent.updateMany({}); }\n}\n');
        plant(CREATOR, 'export class PageRepository {\n    static async create(db) { await db.pageContent.create({}); await db.pageContent.update({}); }\n}\n');
        plant('src/app-layer/usecases/restore.ts', 'export async function restoreFast(db) {\n    await PageContentRepository.store(db, {}, "p", {});\n}\n');
        plant('src/app/api/sneaky/route.ts', 'export const q = Prisma.sql`UPDATE "PageContent" SET "state" = NULL`;\n');
    });

    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    it('flags SQL against the table elsewhere', () => {
        expect(tableTouchers(root)).toEqual(['src/app/api/sneaky/route.ts']);
    });

    it('flags a create path that updates the content', () => {
        expect(creatorWrites(root)).toEqual(['update']);
    });

    it('flags a second caller of the store', () => {
        expect(storeCallers(root)).toEqual(['src/app-layer/usecases/restore.ts#restoreFast']);
    });
});
