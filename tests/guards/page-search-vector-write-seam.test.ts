/**
 * One seam for page search vectors (sub-phase 4.1f; ADR 0008, "Pages, and
 * rich-text descriptions and comments"; owner decision 347).
 *
 *   1. Only `src/app-layer/repositories/PageSearchVectorRepository.ts` touches
 *      the `PageSearchVector` table: no other file under `src/` names it in
 *      SQL, reaches its Prisma delegate or calls `search_page_contents`, the
 *      search function that reads it (its body is pinned by
 *      `search-definer-functions.test.ts`).
 *   2. Every function under `src/app-layer/` that writes a page's body or a
 *      page comment's text calls the seam in the same function, so in the
 *      same transaction: `PageContentRepository.store` (the collaboration
 *      server's store path), `PageCommentRepository.create` and
 *      `PageCommentRepository.edit` must call
 *      `PageSearchVectorRepository.replaceForSource`; a page comment's soft
 *      delete (`PageCommentRepository.softDelete`) must call `removeForComments`.
 *      The writers found are pinned, so a new one is a reviewed change here.
 *      One writer is named here as not indexed yet (`NOT_INDEXED_YET`, with
 *      its reason): a canvas's store (4.2b), whose text joins the vectors
 *      with 4.2d (decision 396); it must then call the seam like the rest.
 *   3. The seam's bulk path, `insertBulkForSeed`, has one caller, the scale
 *      seeder's pages (`scripts/seed-scale/pages.ts`), and nothing under
 *      `scripts/` writes the table any other way.
 *
 * The configuration literal is `search-vector-write-seam.test.ts`'s check,
 * over every source and migration. The population comes from git; the
 * detectors prove themselves against a planted repository.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import ts from 'typescript';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';

const SEAM = 'src/app-layer/repositories/PageSearchVectorRepository.ts';
const BULK_CALLERS = ['scripts/seed-scale/pages.ts'];

/** Files under src/ (other than the seam) that name the table in SQL, reach its delegate or call its search function. */
function tableTouchers(root: string): string[] {
    return gitFiles(root)
        .filter((rel) => rel.startsWith('src/') && /\.tsx?$/.test(rel) && rel !== SEAM)
        .filter((rel) => {
            const src = fs.readFileSync(path.join(root, rel), 'utf8');
            return /"PageSearchVector"/.test(src) || /\.pageSearchVector\b/.test(src) || /\bsearch_page_contents\b/.test(src);
        });
}

/** Files under scripts/ that write the table other than through the seam. */
function scriptWriters(root: string): string[] {
    return gitFiles(root)
        .filter((rel) => rel.startsWith('scripts/') && /\.(ts|mts|mjs|js)$/.test(rel))
        .filter((rel) => {
            const src = fs.readFileSync(path.join(root, rel), 'utf8');
            return (
                /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"PageSearchVector"/i.test(src) ||
                /\.pageSearchVector\s*\.\s*(create|createMany|update|updateMany|upsert|delete|deleteMany)\b/.test(src)
            );
        });
}

/** Files other than the seam that call its bulk path. */
function bulkCallers(root: string): string[] {
    return gitFiles(root)
        .filter((rel) => /\.(ts|tsx|mts)$/.test(rel) && rel !== SEAM && !rel.startsWith('tests/'))
        .filter((rel) => /\bPageSearchVectorRepository\.insertBulkForSeed\s*\(/.test(fs.readFileSync(path.join(root, rel), 'utf8')));
}

const TEXT_WRITES = ['PageContentRepository.store', 'PageCommentRepository.create', 'PageCommentRepository.edit'];

/**
 * Writers of a page body that do not call the seam yet, each with its reason.
 * Shrink it; never grow it without the decision that says so.
 */
const NOT_INDEXED_YET: Record<string, string> = {
    // A canvas's store path (4.2b): a canvas's shape texts become its page body's vector with 4.2d
    // (decision 396, docs/canvas.md "The store path"); the rebuild's page walk reads text pages only.
    'src/app-layer/usecases/page-collaboration.ts#storeCanvasContent': '4.2d indexes a canvas (decision 396)',
};
const COMMENT_DELETE = 'PageCommentRepository.softDelete';

interface Writer {
    file: string;
    fn: string;
    needs: 'replaceForSource' | 'removeForComments';
    calls: boolean;
}

function enclosingFunction(node: ts.Node): { node: ts.Node; name: string } | null {
    for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
        // An inner callback (`runInTenantContext(ctx, async (db) => …)`) belongs to its outer function.
        if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) return { node: n, name: n.name?.getText() ?? '<anonymous>' };
    }
    return null;
}

/** Every writer function under src/app-layer/ (outside the repositories) and whether it calls the seam it needs. */
function writers(root: string): Writer[] {
    const out = new Map<string, Writer>();
    for (const rel of gitFiles(root).filter((r) => r.startsWith('src/app-layer/') && r.endsWith('.ts') && !r.startsWith('src/app-layer/repositories/'))) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        if (!/PageContentRepository|PageCommentRepository/.test(text)) continue;
        const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
        const visit = (node: ts.Node) => {
            if (ts.isCallExpression(node)) {
                const callee = node.expression.getText(sf);
                const needs: Writer['needs'] | null = TEXT_WRITES.includes(callee) ? 'replaceForSource' : callee === COMMENT_DELETE ? 'removeForComments' : null;
                const fn = needs ? enclosingFunction(node) : null;
                if (needs && fn) {
                    out.set(`${rel}#${fn.name}#${needs}`, {
                        file: rel,
                        fn: fn.name,
                        needs,
                        calls: fn.node.getText(sf).includes(`PageSearchVectorRepository.${needs}(`),
                    });
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(sf);
    }
    return [...out.values()].sort((a, b) => (`${a.file}#${a.fn}` < `${b.file}#${b.fn}` ? -1 : 1));
}

describe('page search vectors — one seam', () => {
    it('only PageSearchVectorRepository touches the PageSearchVector table and its search function', () => {
        expect(tableTouchers(REPO_ROOT)).toEqual([]);
    });

    it('nothing under scripts/ writes the table except through the seam', () => {
        expect(scriptWriters(REPO_ROOT)).toEqual([]);
    });

    it("the seam's bulk path has exactly one caller, the scale seeder's pages", () => {
        expect(bulkCallers(REPO_ROOT)).toEqual(BULK_CALLERS);
    });

    it('finds the writers of page bodies and page comments (the population is real)', () => {
        expect(writers(REPO_ROOT).map((w) => `${w.file}#${w.fn}`)).toEqual([
            'src/app-layer/usecases/page-collaboration.ts#storeCanvasContent',
            'src/app-layer/usecases/page-collaboration.ts#storePageContent',
            'src/app-layer/usecases/page-comment.ts#addPageComment',
            'src/app-layer/usecases/page-comment.ts#deletePageComment',
            'src/app-layer/usecases/page-comment.ts#editPageComment',
        ]);
    });

    it('every writer calls the seam in the same function, so in the same transaction', () => {
        expect(
            writers(REPO_ROOT)
                .filter((w) => !w.calls && !NOT_INDEXED_YET[`${w.file}#${w.fn}`])
                .map((w) => `${w.file}#${w.fn} must call PageSearchVectorRepository.${w.needs}`),
        ).toEqual([]);
    });

    it('a writer named as not indexed yet is still a writer, and does not call the seam (or its entry goes)', () => {
        const found = new Map<string, ReturnType<typeof writers>[number]>(writers(REPO_ROOT).map((w) => [`${w.file}#${w.fn}`, w]));
        for (const key of Object.keys(NOT_INDEXED_YET)) expect({ key, writer: found.has(key), calls: found.get(key)?.calls }).toEqual({ key, writer: true, calls: false });
    });
});

describe('the detectors, against a planted repository', () => {
    let root: string;

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'islestone-page-search-seam-'));
        execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnvFor() });
        const plant = (rel: string, content: string) => {
            fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
            fs.writeFileSync(path.join(root, rel), content);
        };
        plant(
            'src/app-layer/usecases/forgetful.ts',
            [
                'export async function reply(db, ctx, input) {',
                '    return runInTenantContext(ctx, async (db) => PageCommentRepository.create(db, ctx, input));',
                '}',
                'export async function remove(db, ctx, pageId, ids) {',
                '    await PageCommentRepository.softDelete(db, ctx, pageId, ids);',
                '}',
                'export async function quickStore(db, ctx, pageId, write) {',
                '    await PageContentRepository.store(db, ctx, pageId, write);',
                '}',
                'export async function careful(db, ctx, pageId, id, text) {',
                '    await PageCommentRepository.edit(db, ctx, pageId, id, text);',
                '    await PageSearchVectorRepository.replaceForSource(db, ctx, { pageId, commentId: id }, text.body);',
                '}',
            ].join('\n'),
        );
        plant('src/app-layer/usecases/sneaky.ts', 'export const q = Prisma.sql`DELETE FROM "PageSearchVector"`;\n');
        plant('src/app-layer/repositories/OtherRepository.ts', 'export const q = Prisma.sql`SELECT * FROM search_page_contents(${x})`;\n');
        plant('scripts/seed-other.ts', 'await db.$executeRawUnsafe(`INSERT INTO "PageSearchVector" ("id") VALUES (1)`);\n');
        plant('scripts/verify-other.ts', 'await db.$queryRawUnsafe(`SELECT count(*) FROM "PageSearchVector"`);\n');
        plant('src/app-layer/usecases/bulky.ts', 'await PageSearchVectorRepository.insertBulkForSeed(db, ctx, rows);\n');
    });

    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    it('flags a writer that skips the seam and passes one that calls it', () => {
        const found = writers(root);
        expect(found.filter((w) => !w.calls).map((w) => w.fn).sort()).toEqual(['quickStore', 'remove', 'reply']);
        expect(found.find((w) => w.fn === 'careful')?.calls).toBe(true);
    });

    it('flags SQL against the table, or a call of its search function, outside the seam', () => {
        expect(tableTouchers(root)).toEqual(['src/app-layer/repositories/OtherRepository.ts', 'src/app-layer/usecases/sneaky.ts']);
    });

    it('flags a script that writes the table, not one that reads it', () => {
        expect(scriptWriters(root)).toEqual(['scripts/seed-other.ts']);
    });

    it('flags a caller of the bulk path outside the seeder', () => {
        expect(bulkCallers(root)).toEqual(['src/app-layer/usecases/bulky.ts']);
    });
});
