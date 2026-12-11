/**
 * One person rule (sub-phase 5.1a; owner decision 617; docs/porting/maps/5.1.md).
 *
 * An automation runs as the workspace's system user with `actorType`
 * `AUTOMATION` and a mark on its context; every act that only a person may do
 * (a review response, time, time off, health, a mention, a rule's own
 * authoring) must refuse it. `actsAsPerson` in
 * `src/app-layer/policies/person-only.policies.ts` is the one predicate that
 * says so, and every other `…AsPerson` predicate under `src/` must ask it
 * rather than restate the rule, or the next kind of caller (an agent, 6.x)
 * would have to be taught to each copy.
 *
 *   1. `actsAsPerson` is declared exactly once, in that file.
 *   2. Every other exported function whose name ends `AsPerson` calls
 *      `actsAsPerson` or `assertActingAsPerson` in its body, or another such
 *      predicate that does.
 *
 * The population comes from git; the detector proves itself on a planted
 * repository.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import ts from 'typescript';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';

const HOME = 'src/app-layer/policies/person-only.policies.ts';

interface Finding {
    file: string;
    name: string;
    /** The predicate names its body calls. */
    calls: string[];
}

function personPredicates(root: string): Finding[] {
    const out: Finding[] = [];
    for (const rel of gitFiles(root).filter((r) => r.startsWith('src/') && /\.tsx?$/.test(r))) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        if (!/AsPerson\b/.test(text)) continue;
        const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
        const record = (name: string, body: ts.Node | undefined) => {
            const bodyText = body ? body.getText(sf) : '';
            out.push({ file: rel, name, calls: [...bodyText.matchAll(/\b(\w*AsPerson)\s*\(/g)].map((m) => m[1]!) });
        };
        sf.forEachChild((node) => {
            const exported = ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
            if (!exported) return;
            if (ts.isFunctionDeclaration(node) && node.name && /AsPerson$/.test(node.name.text)) record(node.name.text, node.body);
            if (ts.isVariableStatement(node)) {
                for (const d of node.declarationList.declarations) {
                    if (ts.isIdentifier(d.name) && /AsPerson$/.test(d.name.text)) record(d.name.text, d.initializer);
                }
            }
        });
    }
    return out;
}

function problems(root: string): string[] {
    const found = personPredicates(root);
    const homes = found.filter((f) => f.name === 'actsAsPerson');
    const out: string[] = [];
    if (homes.length !== 1 || homes[0]!.file !== HOME) out.push(`actsAsPerson declared at ${homes.map((h) => h.file).join(', ') || 'nowhere'}; expected once, in ${HOME}`);
    // A predicate may ask another that asks actsAsPerson (workload's assert asks its own predicate).
    const sound = new Set(['actsAsPerson', 'assertActingAsPerson']);
    for (let grew = true; grew; ) {
        grew = false;
        for (const f of found) {
            if (!sound.has(f.name) && f.calls.some((c) => sound.has(c))) {
                sound.add(f.name);
                grew = true;
            }
        }
    }
    for (const f of found) {
        if (f.name === 'actsAsPerson' || sound.has(f.name)) continue;
        out.push(`${f.file}: ${f.name} restates the person rule instead of asking actsAsPerson`);
    }
    return out;
}

describe('one person rule (decision 617)', () => {
    it('every …AsPerson predicate asks actsAsPerson, declared once', () => {
        expect(problems(REPO_ROOT)).toEqual([]);
        // The population is real: the predicates of 3.4b, 3.5a, 3.6b, 3.2b, 2.7d and 5.1a are all found.
        const names = personPredicates(REPO_ROOT).map((f) => f.name);
        expect(names).toEqual(expect.arrayContaining(['actsAsPerson', 'recordsTimeAsPerson', 'actsOnWorkloadAsPerson', 'readsWaitingAsPerson', 'setsHealthAsPerson', 'writesAsPerson', 'assertWritesRuleAsPerson']));
    });

    it('the detector catches a restated rule and a second declaration (planted repository)', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'person-only-'));
        try {
            execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnvFor() });
            const plant = (rel: string, content: string) => {
                fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
                fs.writeFileSync(path.join(root, rel), content);
            };
            plant(HOME, 'export function actsAsPerson(ctx) { return !ctx.apiKeyId; }\n');
            plant('src/app-layer/policies/good.policies.ts', 'export function readsAsPerson(ctx) { return actsAsPerson(ctx) && ctx.x; }\n');
            plant('src/app-layer/usecases/good.ts', 'export async function assertReadsAsPerson(ctx) { if (!readsAsPerson(ctx)) throw new Error(); }\n');
            plant('src/app-layer/policies/bad.policies.ts', "export const writesThingAsPerson = (ctx) => !ctx.apiKeyId && ctx.actorType === 'USER';\n");
            expect(problems(root)).toEqual(['src/app-layer/policies/bad.policies.ts: writesThingAsPerson restates the person rule instead of asking actsAsPerson']);
            plant('src/lib/other.ts', 'export function actsAsPerson() { return true; }\n');
            expect(problems(root)[0]).toMatch(/^actsAsPerson declared at /);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
