/**
 * The import's egress (sub-phase 5.5b; docs/porting/maps/5.5.md, "Egress";
 * the map's rule 23; Hardening H5): one module talks to a source.
 *
 *   1. Every import file (the provider folder, the import usecases, the
 *      import's client-safe modules and routes) calls no fetch of any name,
 *      except `provider-http.ts`, which calls `safeFetch(` once, inside its
 *      private `send`.
 *   2. In `provider-http.ts`, every function that calls `send(` checks the
 *      URL's origin (`importOriginOf(`) before its first `send(`, and the
 *      attachment's second hop is checked to be the media origin before it
 *      is sent; `send` is never exported.
 *
 * So no import code reaches a host a source or a person chose but a Jira
 * Cloud site, Atlassian's gateway or the one media hop. Population from git
 * (`gitFiles`); comments masked (`codeOf`); proven against a planted
 * repository.
 *
 * Written fresh for Islestone (the calendar egress guard is the pattern).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';
import { codeOf, functionBodyOf } from '../helpers/source-blocks';

const IMPORT_PATHS = [
    /^src\/app-layer\/integrations\/providers\/import\//,
    /^src\/app-layer\/usecases\/import\//,
    /^src\/app-layer\/jobs\/imports\.ts$/,
    /^src\/lib\/import\//,
    /^src\/app\/api\/t\/\[tenantSlug\]\/import-sources\//,
    /^src\/app\/api\/t\/\[tenantSlug\]\/imports\//,
];
const HTTP_MODULE = 'src/app-layer/integrations/providers/import/provider-http.ts';
const ANY_FETCH_CALL = /\w*fetch\s*\(/gi;
const SENDERS = ['importRequest', 'downloadFromSource'];

function sources(root: string) {
    return gitFiles(root)
        .filter((rel) => rel.startsWith('src/') && /\.tsx?$/.test(rel))
        .map((rel) => ({ rel, code: codeOf(fs.readFileSync(path.join(root, rel), 'utf8')) }));
}
const isImport = (rel: string) => IMPORT_PATHS.some((re) => re.test(rel));

/** Import files that call a fetch they should not, or a provider module that sends before it checks. */
export function importFetchSinks(root: string): string[] {
    return sources(root)
        .filter(({ rel }) => isImport(rel))
        .flatMap(({ rel, code }) => {
            const found = code.match(ANY_FETCH_CALL) ?? [];
            if (rel !== HTTP_MODULE) return found.length > 0 ? [rel] : [];
            const once = found.length === 1 && /^safeFetch\s*\(/.test(found[0]!);
            let send: string;
            try {
                send = functionBodyOf(code, 'send');
            } catch {
                return [rel];
            }
            const sendHoldsTheFetch = /safeFetch\s*\(/.test(send) && !/export\s+(async\s+)?function\s+send\b/.test(code);
            const checked = SENDERS.every((name) => {
                let body: string;
                try {
                    body = functionBodyOf(code, name);
                } catch {
                    return false;
                }
                const check = body.indexOf('importOriginOf(');
                const firstSend = body.search(/\bsend\s*\(/);
                return check > -1 && firstSend > -1 && check < firstSend;
            });
            let hop = false;
            try {
                const body = functionBodyOf(code, 'downloadFromSource');
                const sends = [...body.matchAll(/\bsend\s*\(/g)].map((m) => m.index!);
                const mediaCheck = body.indexOf("!== 'media'");
                hop = sends.length === 2 && mediaCheck > -1 && mediaCheck < sends[1]!;
            } catch {
                hop = false;
            }
            return once && sendHoldsTheFetch && checked && hop ? [] : [rel];
        });
}

describe('import egress, in this repository', () => {
    it('the population is real: the provider module, the reader and the import usecases are found', () => {
        const rels = sources(REPO_ROOT).map((s) => s.rel).filter(isImport);
        expect(rels).toEqual(
            expect.arrayContaining([
                HTTP_MODULE,
                'src/app-layer/integrations/providers/import/jira.ts',
                'src/app-layer/usecases/import/import-source.ts',
                'src/app-layer/usecases/import/jira-run.ts',
                'src/app-layer/usecases/import/import-run.ts',
                'src/lib/import/adf.ts',
            ]),
        );
    });

    it("only provider-http.ts fetches: one safeFetch inside its private send, every sender checking the origin first, the media hop checked before it is sent", () => {
        expect(importFetchSinks(REPO_ROOT)).toEqual([]);
    });
});

describe('the detector, against a planted repository', () => {
    let root: string;

    const GOOD = [
        'async function send(url, init) { return safeFetch(url, init); }',
        "export async function importRequest(url, init) { const k = importOriginOf(url); if (!k) throw 1; return send(url, init); }",
        "export async function downloadFromSource(url, h, t, m) { if (!importOriginOf(url)) throw 1; try { return await send(url, {}); } catch (e) { if (importOriginOf(e.location) !== 'media') throw 1; return send(e.location, {}); } }",
    ].join('\n');

    function plant(files: Record<string, string>): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'islestone-import-egress-'));
        execFileSync('git', ['init', '-q'], { cwd: dir, env: gitEnvFor() });
        for (const [rel, content] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
            fs.writeFileSync(path.join(dir, rel), content);
        }
        return dir;
    }

    afterEach(() => {
        if (root) fs.rmSync(root, { recursive: true, force: true });
    });

    it('passes a provider module that checks before it sends, and flags a stray fetch in another import file but not outside imports or in a comment', () => {
        root = plant({
            [HTTP_MODULE]: GOOD,
            'src/app-layer/integrations/providers/import/jira.ts': 'export const r = await safeFetch(u);\n',
            'src/app-layer/usecases/import/jira-run.ts': 'const r = await resilientFetch(u);\n',
            'src/lib/import/adf.ts': '// fetch(u) in a comment\nexport const a = 1;\n',
            'src/lib/elsewhere.ts': 'await fetch(u);\n',
        });
        expect(importFetchSinks(root).sort()).toEqual(['src/app-layer/integrations/providers/import/jira.ts', 'src/app-layer/usecases/import/jira-run.ts']);
    });

    it('flags a provider module that sends before its check, follows a hop unchecked, exports send, or fetches twice', () => {
        for (const bad of [
            GOOD.replace("const k = importOriginOf(url); if (!k) throw 1; return send(url, init);", 'const r = await send(url, init); importOriginOf(url); return r;'),
            GOOD.replace("if (importOriginOf(e.location) !== 'media') throw 1; ", ''),
            GOOD.replace('async function send', 'export async function send'),
            `${GOOD}\nexport const again = () => fetch(u);`,
        ]) {
            root = plant({ [HTTP_MODULE]: bad });
            expect(importFetchSinks(root)).toEqual([HTTP_MODULE]);
            fs.rmSync(root, { recursive: true, force: true });
        }
        root = plant({ [HTTP_MODULE]: GOOD });
        expect(importFetchSinks(root)).toEqual([]);
    });
});
