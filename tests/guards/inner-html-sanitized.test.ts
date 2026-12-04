/**
 * Every `dangerouslySetInnerHTML` inserts sanitised HTML (owner decision 492;
 * docs/pages.md, "Export and print"; the 4.1 map's 4.1e rule 12).
 *
 * In `src/` (git-listed `.ts` / `.tsx`, the mirrored UI files of
 * `ui-mirror.json` left out: they are inflect-compliance's, checked
 * upstream), every `dangerouslySetInnerHTML` — a JSX attribute or a
 * `createElement` prop — takes an `__html` that is:
 *
 *   1. a call of `sanitizeRichTextHtml(…)`; or
 *   2. a name the same file declares with the type `SanitizedHtml` (a
 *      component's prop, a parameter or a variable), the brand that only
 *      the sanitiser mints, so the compiler holds every caller to it; or
 *   3. a listed exemption: the file and the exact expression, with the
 *      reason it is not user content.
 *
 * And `SanitizedHtml` is minted in one place: a cast to it (`as
 * SanitizedHtml`, `<SanitizedHtml>`) appears only in
 * `src/lib/security/sanitize.ts`, and the type is declared only in
 * `src/lib/security/sanitized-html.ts`. An exemption that no longer matches
 * a site fails, so the list only shrinks with the code.
 *
 * The population comes from git; the detector proves itself against a
 * planted repository. Written fresh for Islestone.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import ts from 'typescript';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';

const MINT = 'src/lib/security/sanitize.ts';
const BRAND = 'src/lib/security/sanitized-html.ts';
const SANITISER = 'sanitizeRichTextHtml';
const BRAND_NAME = 'SanitizedHtml';

/** `file :: expression` → why it is not user content. */
const EXEMPTIONS: Record<string, string> = {
    'src/app/layout.tsx :: THEME_INIT_SCRIPT':
        "The pre-paint theme script: a constant written in `src/lib/theme-constants.ts`, with no input (tests/guards/theme-flash-init.test.ts).",
    'src/app/layout.tsx :: `window.__webpack_nonce__=${JSON.stringify(nonce)};globalThis.__webpack_nonce__=${JSON.stringify(nonce)};`':
        "The CSP nonce bridge: the middleware's per-request nonce, base64 by construction and JSON-encoded (tests/guards/csp-webpack-nonce-bridge.test.ts).",
};

interface Site {
    file: string;
    expression: string;
    ok: 'sanitiser' | 'branded' | 'exempt' | null;
}

function mirrored(root: string): Set<string> {
    const file = path.join(root, 'ui-mirror.json');
    if (!fs.existsSync(file)) return new Set();
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as { files?: Record<string, unknown> };
    return new Set(Object.keys(manifest.files ?? {}));
}

function sources(root: string): string[] {
    const skip = mirrored(root);
    return gitFiles(root).filter((rel) => rel.startsWith('src/') && /\.tsx?$/.test(rel) && !skip.has(rel));
}

function parse(root: string, rel: string): ts.SourceFile {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

/** Names the file declares with the type `SanitizedHtml`. */
function brandedNames(sf: ts.SourceFile): Set<string> {
    const out = new Set<string>();
    const visit = (node: ts.Node) => {
        if ((ts.isPropertySignature(node) || ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && node.type) {
            if (node.type.getText(sf) === BRAND_NAME && node.name && ts.isIdentifier(node.name)) out.add(node.name.text);
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
}

/** The `__html` value of an inner-HTML object literal, or the object itself when it is not a literal. */
function htmlValue(value: ts.Expression): ts.Expression {
    const inner = ts.isParenthesizedExpression(value) ? value.expression : value;
    if (ts.isObjectLiteralExpression(inner)) {
        for (const p of inner.properties) {
            if (ts.isPropertyAssignment(p) && p.name.getText() === '__html') return p.initializer;
        }
    }
    return inner;
}

function judge(sf: ts.SourceFile, rel: string, value: ts.Expression, branded: Set<string>): Site {
    const expression = value.getText(sf);
    let ok: Site['ok'] = null;
    if (ts.isCallExpression(value) && value.expression.getText(sf) === SANITISER) ok = 'sanitiser';
    else if (ts.isIdentifier(value) && branded.has(value.text)) ok = 'branded';
    else if (ts.isPropertyAccessExpression(value) && branded.has(value.name.text)) ok = 'branded';
    else if (`${rel} :: ${expression}` in EXEMPTIONS) ok = 'exempt';
    return { file: rel, expression, ok };
}

/** Every inner-HTML site in `src/`, judged. */
export function innerHtmlSites(root: string): Site[] {
    const out: Site[] = [];
    for (const rel of sources(root)) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        if (!text.includes('dangerouslySetInnerHTML')) continue;
        const sf = parse(root, rel);
        const branded = brandedNames(sf);
        const visit = (node: ts.Node) => {
            if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'dangerouslySetInnerHTML') {
                const init = node.initializer;
                const expr = init && ts.isJsxExpression(init) ? init.expression : undefined;
                out.push(expr ? judge(sf, rel, htmlValue(expr), branded) : { file: rel, expression: '<none>', ok: null });
            } else if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && node.name.getText(sf) === 'dangerouslySetInnerHTML') {
                const value = ts.isPropertyAssignment(node) ? node.initializer : node.name;
                out.push(judge(sf, rel, htmlValue(value), branded));
            }
            ts.forEachChild(node, visit);
        };
        visit(sf);
    }
    return out;
}

/** Casts to `SanitizedHtml` and declarations of it outside their one home each. */
export function brandProblems(root: string): string[] {
    const out: string[] = [];
    for (const rel of sources(root)) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        if (!text.includes(BRAND_NAME)) continue;
        const sf = parse(root, rel);
        const visit = (node: ts.Node) => {
            if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) && /\bSanitizedHtml\b/.test(node.type.getText(sf)) && rel !== MINT) {
                out.push(`${rel}: a cast to SanitizedHtml (${node.getText(sf).slice(0, 80)})`);
            }
            if ((ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name.text === BRAND_NAME && rel !== BRAND) {
                out.push(`${rel}: SanitizedHtml declared again`);
            }
            ts.forEachChild(node, visit);
        };
        visit(sf);
    }
    return out.sort();
}

describe('every dangerouslySetInnerHTML inserts sanitised HTML (decision 492)', () => {
    const sites = innerHtmlSites(REPO_ROOT);

    it('finds the sites it claims to cover', () => {
        expect(sites.map((s) => s.file)).toEqual(
            expect.arrayContaining(['src/app/layout.tsx', 'src/components/pages/versions/PageDocument.tsx']),
        );
    });

    it('every site is sanitised, branded or exempt with a reason', () => {
        expect(sites.filter((s) => s.ok === null).map((s) => `${s.file} :: ${s.expression}`)).toEqual([]);
    });

    it('the version view and the print view insert only SanitizedHtml', () => {
        expect(sites.filter((s) => s.file === 'src/components/pages/versions/PageDocument.tsx').map((s) => s.ok)).toEqual(['branded']);
    });

    it('SanitizedHtml is minted only by the sanitiser and declared once', () => {
        expect(brandProblems(REPO_ROOT)).toEqual([]);
    });

    it('every exemption still matches a site', () => {
        const used = new Set(sites.filter((s) => s.ok === 'exempt').map((s) => `${s.file} :: ${s.expression}`));
        expect(Object.keys(EXEMPTIONS).filter((k) => !used.has(k))).toEqual([]);
    });
});

describe('the detector, against a planted repository', () => {
    let root: string;

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'islestone-inner-html-'));
        execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnvFor() });
        const plant = (rel: string, content: string) => {
            fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
            fs.writeFileSync(path.join(root, rel), content);
        };
        plant('ui-mirror.json', JSON.stringify({ files: { 'src/components/ui/Mirrored.tsx': 'hash' } }));
        plant('src/components/ui/Mirrored.tsx', 'export const M = ({ x }: { x: string }) => <div dangerouslySetInnerHTML={{ __html: x }} />;\n');
        plant('src/components/Raw.tsx', 'export const Raw = ({ text }: { text: string }) => <div dangerouslySetInnerHTML={{ __html: text }} />;\n');
        plant('src/components/Called.tsx', "import { sanitizeRichTextHtml } from '@/lib/security/sanitize';\nexport const C = ({ t }: { t: string }) => <div dangerouslySetInnerHTML={{ __html: sanitizeRichTextHtml(t) }} />;\n");
        plant('src/components/Branded.tsx', 'export const B = ({ html }: { html: SanitizedHtml }) => <div dangerouslySetInnerHTML={{ __html: html }} />;\n');
        plant('src/components/Mislabelled.tsx', 'export const L = ({ html }: { html: string }) => <div dangerouslySetInnerHTML={{ __html: html }} />;\n');
        plant('src/components/Element.ts', "import { createElement } from 'react';\nexport const E = (s: string) => createElement('div', { dangerouslySetInnerHTML: { __html: s } });\n");
        plant('src/components/Forged.tsx', "export const f = (s: string) => s as SanitizedHtml;\nexport const g = (s: string) => s as unknown as SanitizedHtml;\n");
        plant('src/lib/security/sanitize.ts', "export const sanitizeRichTextHtml = (s: string) => s as SanitizedHtml;\n");
        plant('src/lib/other.ts', 'export type SanitizedHtml = string;\n');
    });

    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    it('flags raw and mislabelled HTML, a createElement prop, and skips the mirrored file', () => {
        const sites = innerHtmlSites(root);
        expect(sites.filter((s) => s.ok === null).map((s) => `${s.file} :: ${s.expression}`).sort()).toEqual([
            'src/components/Element.ts :: s',
            'src/components/Mislabelled.tsx :: html',
            'src/components/Raw.tsx :: text',
        ]);
        expect(sites.find((s) => s.file === 'src/components/Called.tsx')?.ok).toBe('sanitiser');
        expect(sites.find((s) => s.file === 'src/components/Branded.tsx')?.ok).toBe('branded');
        expect(sites.some((s) => s.file === 'src/components/ui/Mirrored.tsx')).toBe(false);
    });

    it('flags a forged brand and a second declaration, and lets the sanitiser mint it', () => {
        expect(brandProblems(root)).toEqual([
            'src/components/Forged.tsx: a cast to SanitizedHtml (s as SanitizedHtml)',
            'src/components/Forged.tsx: a cast to SanitizedHtml (s as unknown as SanitizedHtml)',
            'src/lib/other.ts: SanitizedHtml declared again',
        ]);
    });
});
