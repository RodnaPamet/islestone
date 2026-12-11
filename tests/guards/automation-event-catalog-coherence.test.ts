/**
 * The automation event catalogue and its emitters agree (sub-phase 5.1a;
 * owner decision 618; docs/porting/maps/5.1.md, "Events").
 *
 * `AUTOMATION_EVENTS` (`src/app-layer/automation/events.ts`) is what a rule
 * may trigger on. A name there with no emitter is a trigger a person can save
 * and that never fires; a reserved name (`RESERVED_AUTOMATION_EVENTS`, 5.1d,
 * 5.3, 5.4) emitted early fires rules nobody could have saved. TypeScript
 * already refuses an emitted name outside the catalogue (`EmitAutomationEvent`
 * is keyed on it); this guard holds the other two directions:
 *
 *   1. every catalogue name appears as a string literal inside a call of an
 *      emitter (`emitAutomationEvent`, `emitWorkItemEvent`, `emitPageEvent`,
 *      `emitRecordEvent`, any `emit…Event`) somewhere under `src/`;
 *   2. no reserved name does;
 *   3. no name is both in the catalogue and reserved.
 *
 * The population comes from git; the detector proves itself on a planted
 * repository.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import ts from 'typescript';

import { AUTOMATION_EVENT_NAMES, RESERVED_AUTOMATION_EVENTS } from '@/app-layer/automation/events';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';

const EMITTER = /^emit\w*Event$/;

/** Every upper-case string literal passed, at any depth, to an emitter call under `src/`. */
function emittedNames(root: string): Set<string> {
    const out = new Set<string>();
    for (const rel of gitFiles(root).filter((r) => r.startsWith('src/') && /\.tsx?$/.test(r))) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        if (!/emit\w*Event\s*\(/.test(text)) continue;
        const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
        const collect = (node: ts.Node) => {
            if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && /^[A-Z][A-Z0-9_]+$/.test(node.text)) out.add(node.text);
            ts.forEachChild(node, collect);
        };
        const visit = (node: ts.Node) => {
            if (ts.isCallExpression(node)) {
                const callee = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : '';
                if (EMITTER.test(callee)) node.arguments.forEach(collect);
            }
            ts.forEachChild(node, visit);
        };
        visit(sf);
    }
    return out;
}

function problems(root: string, catalogue: readonly string[], reserved: readonly string[]): string[] {
    const emitted = emittedNames(root);
    return [
        ...catalogue.filter((n) => !emitted.has(n)).map((n) => `${n} is a trigger with no emitter`),
        ...reserved.filter((n) => emitted.has(n)).map((n) => `${n} is reserved but emitted`),
        ...catalogue.filter((n) => reserved.includes(n)).map((n) => `${n} is both in the catalogue and reserved`),
    ];
}

describe('the automation event catalogue and its emitters (decision 618)', () => {
    it('every trigger has an emitter, and no reserved name is emitted', () => {
        expect(AUTOMATION_EVENT_NAMES.length).toBeGreaterThan(30);
        expect(problems(REPO_ROOT, AUTOMATION_EVENT_NAMES, Object.keys(RESERVED_AUTOMATION_EVENTS))).toEqual([]);
    });

    it('the detector finds a silent trigger and an early reserved one (planted repository)', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'event-catalogue-'));
        try {
            execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnvFor() });
            const plant = (rel: string, content: string) => {
                fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
                fs.writeFileSync(path.join(root, rel), content);
            };
            plant(
                'src/app-layer/usecases/a.ts',
                [
                    "await emitWorkItemEvent(ctx, 'WORK_ITEM_CREATED', item, 1, {}, db);",
                    "await emitAutomationEvent(ctx, { event: done ? 'REVIEW_ROUND_COMPLETED' : 'REVIEW_ROUND_RETURNED', entityId: id });",
                    "await bus.emitPageEvent(ctx, db, 'WORK_ITEM_DUE', page, 'k');",
                    "const unrelated = 'PAGE_EDITED';",
                ].join('\n'),
            );
            expect(problems(root, ['WORK_ITEM_CREATED', 'REVIEW_ROUND_COMPLETED', 'REVIEW_ROUND_RETURNED', 'PAGE_EDITED'], ['WORK_ITEM_DUE', 'CYCLE_STARTED'])).toEqual([
                'PAGE_EDITED is a trigger with no emitter',
                'WORK_ITEM_DUE is reserved but emitted',
            ]);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
