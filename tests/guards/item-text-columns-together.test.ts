/**
 * GUARD: an item-text document and its plain-text projection are written
 * together (sub-phase 4.1g; docs/porting/maps/4.1.md, "Rich text in work
 * items (4.1g; decision 340)"; owner decisions 368 and 369).
 *
 * A work item's description, a comment's body and an item template's
 * description are stored twice: the document (`descriptionJson`,
 * `bodyJson`, encrypted) and its plain-text projection (`description`,
 * `body`), which search, the activity feed, the digest's checks and the
 * previous image read. A write that sets one without the other leaves the
 * row saying two things, and the read-time stale check
 * (`itemTextFromStored`) would then show the projection over the document.
 *
 * The rule, checked over every `src/` file by AST: wherever a document column
 * is written (an object property or an assignment named `descriptionJson` or
 * `bodyJson`, other than a `select`'s `true` or a destructuring), the same
 * function also writes its text column (`description` / `body`) from the
 * same item text: both values name the same identifier (`text.json` beside
 * `text.plainText`, or a repository's `text.bodyJson` beside `text.body`).
 * Reads (`where`, `select`) are not writes. The one raw writer, the conversion's
 * `ItemTextConversionRepository`, writes both columns in one SQL statement
 * and is not a property write.
 *
 * The population comes from git; the detector proves itself against a
 * planted repository.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import ts from 'typescript';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';

const PAIRS: Readonly<Record<string, string>> = { descriptionJson: 'description', bodyJson: 'body' };

interface Write {
    name: string;
    value: ts.Expression;
    fn: ts.Node | null;
}

function nameOf(node: ts.PropertyName | ts.MemberName): string | null {
    if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isPrivateIdentifier(node)) return node.text;
    return null;
}

function enclosingFunction(node: ts.Node): ts.Node | null {
    for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
        if (ts.isFunctionLike(p)) return p;
    }
    return null;
}

/** Every property or assignment write in a file, with its enclosing function. */
function writesOf(file: string, text: string): Write[] {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const out: Write[] = [];
    const visit = (node: ts.Node) => {
        if (ts.isPropertyAssignment(node)) {
            const name = nameOf(node.name);
            // A destructuring pattern's property is a read, not a write.
            const inPattern = ts.isObjectLiteralExpression(node.parent) && isAssignmentPattern(node.parent);
            if (name && !inPattern && !inQueryShape(node)) out.push({ name, value: node.initializer, fn: enclosingFunction(node) });
        } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
            const name = nameOf(node.left.name);
            if (name) out.push({ name, value: node.right, fn: enclosingFunction(node) });
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
}

/** A property inside a query's `where`, `select`, `include` or `orderBy` is a read, not a write. */
function inQueryShape(node: ts.Node): boolean {
    for (let p: ts.Node | undefined = node.parent; p && !ts.isFunctionLike(p); p = p.parent) {
        if (ts.isPropertyAssignment(p) && ['where', 'select', 'include', 'orderBy'].includes(nameOf(p.name) ?? '')) return true;
    }
    return false;
}

function isAssignmentPattern(obj: ts.ObjectLiteralExpression): boolean {
    const p = obj.parent;
    return !!p && ts.isBinaryExpression(p) && p.left === obj && p.operatorToken.kind === ts.SyntaxKind.EqualsToken;
}

/** The identifiers an expression names (its roots, e.g. `text` in `text?.json ?? null`). */
function identifiersOf(expr: ts.Node): Set<string> {
    const names = new Set<string>();
    const visit = (n: ts.Node) => {
        if (ts.isIdentifier(n) && !(n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) names.add(n.text);
        ts.forEachChild(n, visit);
    };
    visit(expr);
    return names;
}

/** Document writes in `root`'s `src/` with no text write beside them, as `file: column`. */
function unpaired(root: string): string[] {
    const problems: string[] = [];
    for (const rel of gitFiles(root).filter((f) => f.startsWith('src/') && /\.tsx?$/.test(f))) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        if (!/\b(descriptionJson|bodyJson)\b/.test(text)) continue;
        const writes = writesOf(rel, text);
        for (const w of writes) {
            const textColumn = PAIRS[w.name];
            if (!textColumn) continue;
            if (w.value.kind === ts.SyntaxKind.TrueKeyword || w.value.kind === ts.SyntaxKind.FalseKeyword) continue; // a select
            const roots = identifiersOf(w.value);
            const paired = writes.some((o) => o.fn === w.fn && o.name === textColumn && [...identifiersOf(o.value)].some((id) => roots.has(id)));
            if (!paired) problems.push(`${rel}: ${w.name}`);
        }
    }
    return problems.sort();
}

describe('item-text columns are written together (4.1g)', () => {
    it('every write of a document column writes its projection from the same item text', () => {
        expect(unpaired(REPO_ROOT)).toEqual([]);
    });

    it('has a population to check', () => {
        // The writers of 4.1g: item create (two paths) and update, comment add and edit,
        // page comment add and edit, item templates and project templates' item templates.
        const files = gitFiles(REPO_ROOT).filter((f) => f.startsWith('src/') && /\.tsx?$/.test(f));
        const count = files.reduce((n, rel) => {
            const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
            return n + writesOf(rel, text).filter((w) => PAIRS[w.name] && w.value.kind !== ts.SyntaxKind.TrueKeyword).length;
        }, 0);
        expect(count).toBeGreaterThanOrEqual(8);
    });

    it('proves itself on a planted repository', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'item-text-columns-'));
        try {
            const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: gitEnvFor(), stdio: 'ignore' });
            git('init', '-q');
            fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
            fs.writeFileSync(
                path.join(dir, 'src/good.ts'),
                [
                    'export function a(text: { json: string; plainText: string }) { return { description: text.plainText, descriptionJson: text.json }; }',
                    'export function b(text: { json: string; plainText: string }, patch: Record<string, string>) { patch.body = text.plainText; patch.bodyJson = text.json; }',
                    'export const select = { descriptionJson: true };',
                    'export function c(row: { bodyJson: string }) { const { bodyJson } = row; return bodyJson; }',
                    'export const where = { where: { descriptionJson: null } };',
                ].join('\n'),
            );
            fs.writeFileSync(
                path.join(dir, 'src/bad.ts'),
                [
                    'export function d(text: { json: string; plainText: string }) { return { descriptionJson: text.json }; }',
                    'export function e(text: { json: string }, other: { plainText: string }) { return { body: other.plainText, bodyJson: text.json }; }',
                ].join('\n'),
            );
            git('add', '-A');
            expect(unpaired(dir)).toEqual(['src/bad.ts: bodyJson', 'src/bad.ts: descriptionJson']);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
