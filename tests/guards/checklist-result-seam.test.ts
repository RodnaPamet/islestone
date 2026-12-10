/**
 * Check results are written through one seam (sub-phase 4.5b; ADR 0018;
 * owner decisions 468, 470 and 478; docs/porting/maps/4.5.md, "Guards").
 *
 *   1. Only `ChecklistRecordRepository` writes the `CheckResult` table:
 *      no other file under `src/` uses a writing method of its Prisma
 *      delegate or names it in a writing SQL statement.
 *   2. A result's value is written by two repository methods, `insertResult`
 *      and `updateResult`, each called by one function, `recordCheckResult`
 *      (`src/app-layer/usecases/checklist-record.ts`), which asks
 *      `assertActingAsPerson`. So no job, automation rule, import or agent
 *      path records a result.
 *   3. A result is repointed (`repointResults`) or removed
 *      (`markResultsRemoved`) only by `moveChecklistRecordToVersion`, and only
 *      that function sets the move's marker (`setMoveMarker`), which is the
 *      one place in `src/` that names the setting the triggers read.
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

const SEAM = 'src/app-layer/repositories/ChecklistRecordRepository.ts';
const USECASE = 'src/app-layer/usecases/checklist-record.ts';
const MARKER = 'app.checklist_record_move';

const DELEGATE_WRITE = /\.checkResult\s*\.\s*(create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany)\s*\(/;
const SQL_WRITE = /(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"CheckResult"/i;

function sources(root: string): string[] {
    return gitFiles(root).filter((rel) => rel.startsWith('src/') && /\.tsx?$/.test(rel));
}

/** Files other than the seam that write the result table. */
export function tableWriters(root: string): string[] {
    return sources(root)
        .filter((rel) => rel !== SEAM)
        .filter((rel) => {
            const src = fs.readFileSync(path.join(root, rel), 'utf8');
            return DELEGATE_WRITE.test(src) || SQL_WRITE.test(src);
        });
}

/** The seam's methods whose body writes the result table. */
export function seamWriters(root: string): string[] {
    const file = path.join(root, SEAM);
    if (!fs.existsSync(file)) return [];
    const sf = ts.createSourceFile(SEAM, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const out: string[] = [];
    const visit = (node: ts.Node) => {
        if (ts.isMethodDeclaration(node) && node.body) {
            const body = node.body.getText(sf);
            if (DELEGATE_WRITE.test(body) || SQL_WRITE.test(body)) out.push(node.name.getText(sf));
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return out.sort();
}

/** `file: function` of every call of `ChecklistRecordRepository.<method>` under `src/`. */
export function callersOf(root: string, method: string): string[] {
    const out = new Set<string>();
    for (const rel of sources(root)) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        if (!text.includes(method)) continue;
        const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
        const visit = (node: ts.Node) => {
            if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === method && /ChecklistRecordRepository$/.test(node.expression.expression.getText(sf))) {
                let fn = '(module)';
                for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
                    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) {
                        fn = n.name.getText(sf);
                        break;
                    }
                }
                out.add(`${rel}: ${fn}`);
            }
            ts.forEachChild(node, visit);
        };
        visit(sf);
    }
    return [...out].sort();
}

/** Files under `src/` that name the move's marker setting. */
export function markerNamers(root: string): string[] {
    return sources(root).filter((rel) => fs.readFileSync(path.join(root, rel), 'utf8').includes(MARKER));
}

/** Whether a top-level function of the usecase file calls `assertActingAsPerson`. */
function asksForAPerson(root: string, name: string): boolean {
    const sf = ts.createSourceFile(USECASE, fs.readFileSync(path.join(root, USECASE), 'utf8'), ts.ScriptTarget.Latest, true);
    const fn = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name);
    return Boolean(fn?.body && /\bassertActingAsPerson\s*\(/.test(fn.body.getText(sf)));
}

describe('check results are written through one seam', () => {
    it('writes the result table only in its repository', () => {
        expect(tableWriters(REPO_ROOT)).toEqual([]);
    });

    it('writes it in four methods, and no more', () => {
        expect(seamWriters(REPO_ROOT)).toEqual(['insertResult', 'markResultsRemoved', 'repointResults', 'updateResult']);
    });

    it('records a value only in recordCheckResult, a person\'s act', () => {
        expect(callersOf(REPO_ROOT, 'insertResult')).toEqual([`${USECASE}: recordCheckResult`]);
        expect(callersOf(REPO_ROOT, 'updateResult')).toEqual([`${USECASE}: recordCheckResult`]);
        expect(asksForAPerson(REPO_ROOT, 'recordCheckResult')).toBe(true);
    });

    it('repoints and removes results, and sets the marker, only in the move', () => {
        const move = [`${USECASE}: moveChecklistRecordToVersion`];
        expect(callersOf(REPO_ROOT, 'repointResults')).toEqual(move);
        expect(callersOf(REPO_ROOT, 'markResultsRemoved')).toEqual(move);
        expect(callersOf(REPO_ROOT, 'setMoveMarker')).toEqual(move);
        expect(markerNamers(REPO_ROOT)).toEqual([SEAM]);
        expect(asksForAPerson(REPO_ROOT, 'moveChecklistRecordToVersion')).toBe(true);
    });

    describe('the detectors, against a planted repository', () => {
        let root: string;
        beforeAll(() => {
            root = fs.mkdtempSync(path.join(os.tmpdir(), 'checklist-result-seam-'));
            const write = (rel: string, text: string) => {
                fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
                fs.writeFileSync(path.join(root, rel), text);
            };
            write(SEAM, 'export class ChecklistRecordRepository {\n  static async insertResult(db: any) { return db.checkResult.create({ data: {} }); }\n  static async results(db: any) { return db.checkResult.findMany({}); }\n  static async setMoveMarker(db: any) { await db.$executeRaw`SELECT set_config(\'app.checklist_record_move\', \'x\', true)`; }\n}\n');
            write('src/app-layer/jobs/stamp.ts', 'import { ChecklistRecordRepository } from "x";\nexport async function stampResults(db: any) {\n  await db.checkResult.updateMany({ data: { value: "PASSED" } });\n  await ChecklistRecordRepository.insertResult(db);\n}\n');
            write('src/app-layer/jobs/raw.ts', 'export const sql = `UPDATE "CheckResult" SET "value" = \'PASSED\'`;\nexport const marker = "app.checklist_record_move";\n');
            write('src/app-layer/jobs/reads.ts', 'export const read = (db: any) => db.checkResult.findMany({});\nexport const sql = `SELECT 1 FROM "CheckResult"`;\n');
            execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnvFor() });
            execFileSync('git', ['add', '-A'], { cwd: root, env: gitEnvFor() });
        });
        afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

        it('finds a delegate write and a raw write outside the seam, and no plain read', () => {
            expect(tableWriters(root)).toEqual(['src/app-layer/jobs/raw.ts', 'src/app-layer/jobs/stamp.ts']);
        });

        it('names the seam\'s writers and a caller outside the usecase', () => {
            expect(seamWriters(root)).toEqual(['insertResult']);
            expect(callersOf(root, 'insertResult')).toEqual(['src/app-layer/jobs/stamp.ts: stampResults']);
        });

        it('finds a second file naming the marker', () => {
            expect(markerNamers(root)).toEqual(['src/app-layer/jobs/raw.ts', SEAM].sort());
        });
    });
});
