/**
 * tldraw stays on 3.x, pinned exactly at 3.15.6 (ADR 0001 D3; owner decision
 * 379; ADR 0016; `docs/canvas.md`, "Pinned"). The 3.x licence permits
 * production use with the watermark visible and no key; from 4.0.0 it does
 * not. Any upgrade, even a patch, is a hand-made pull request that re-reads
 * the licence and the trademark policy, so this guard holds:
 *
 *   - `package.json` declares `tldraw` and `@tldraw/assets` at exactly
 *     `3.15.6`, and no other `@tldraw/*` package directly;
 *   - every `tldraw` and `@tldraw/*` in `package-lock.json`, at any nesting,
 *     is a known package at exactly `3.15.6`; nothing of tldraw's hosted sync
 *     (`@tldraw/sync*`) is in the tree;
 *   - each of the five packages whose declaration is `SEE LICENSE IN
 *     LICENSE.md` has its licence-gate exemption pinned to that version;
 *   - `src/lib/canvas/assets.ts` (the self-hosted assets' path) names it;
 *   - the tracking URL tldraw's `LicenseManager` requests is still the one
 *     the CSP sink counts (`blockedKind`), so a change to it is noticed.
 *
 * There is deliberately no test of the watermark itself (decision 385); the
 * rule that it stays visible and unaltered still binds, and review holds it.
 *
 * Written fresh for Islestone. The detectors prove themselves against
 * planted lockfiles.
 */
import fs from 'node:fs';
import path from 'node:path';

import { blockedKind } from '@/lib/security/csp-violations';
import { TLDRAW_VERSION } from '@/lib/canvas/assets';

import { REPO_ROOT } from '../helpers/git-files';

const PINNED = '3.15.6';
/** Every tldraw package the tree may hold, all at `PINNED`. */
const KNOWN = ['tldraw', '@tldraw/assets', '@tldraw/editor', '@tldraw/state', '@tldraw/state-react', '@tldraw/store', '@tldraw/tlschema', '@tldraw/utils', '@tldraw/validate'];
/** The five that carry tldraw's own licence declaration (decision 379). */
const LICENSED = ['tldraw', '@tldraw/assets', '@tldraw/editor', '@tldraw/utils', '@tldraw/validate'];

interface LockEntry {
    version?: string;
    license?: string;
}

/** Problems with the tldraw packages a lockfile's `packages` map holds. */
export function lockfileProblems(packages: Record<string, LockEntry>): string[] {
    const problems: string[] = [];
    for (const [where, entry] of Object.entries(packages)) {
        const m = /(?:^|\/)node_modules\/((?:@tldraw\/[^/]+)|tldraw)$/.exec(where);
        if (!m) continue;
        const name = m[1]!;
        if (name.startsWith('@tldraw/sync')) problems.push(`${where}: tldraw's hosted sync is not used`);
        else if (!KNOWN.includes(name)) problems.push(`${where}: ${name} is not a known tldraw package; read its licence and add it`);
        if (entry.version !== PINNED) problems.push(`${where}: ${entry.version ?? '(no version)'}, not ${PINNED}`);
    }
    return problems;
}

/** Problems with how `package.json` declares tldraw. */
export function manifestProblems(deps: Record<string, string>): string[] {
    const problems: string[] = [];
    for (const name of ['tldraw', '@tldraw/assets']) {
        if (deps[name] !== PINNED) problems.push(`${name}: declared ${deps[name] ?? '(missing)'}, not exactly ${PINNED}`);
    }
    for (const name of Object.keys(deps)) {
        if (name.startsWith('@tldraw/') && name !== '@tldraw/assets') problems.push(`${name}: declared directly; only tldraw and @tldraw/assets are`);
    }
    return problems;
}

const read = (rel: string) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));

describe('tldraw is pinned at 3.15.6 (decision 379)', () => {
    const lock = read('package-lock.json') as { packages: Record<string, LockEntry> };
    const manifest = read('package.json') as { dependencies: Record<string, string>; devDependencies?: Record<string, string> };

    it('the lockfile holds the tldraw packages, every one at the pinned version', () => {
        const names = new Set(
            Object.keys(lock.packages)
                .map((k) => /(?:^|\/)node_modules\/((?:@tldraw\/[^/]+)|tldraw)$/.exec(k)?.[1])
                .filter((n): n is string => Boolean(n)),
        );
        // The population: an empty scan would pass every assertion below.
        expect([...names].sort()).toEqual([...KNOWN].sort());
        expect(lockfileProblems(lock.packages)).toEqual([]);
    });

    it('package.json declares tldraw and @tldraw/assets exactly, and nothing else of tldraw', () => {
        expect(manifestProblems({ ...manifest.dependencies, ...(manifest.devDependencies ?? {}) })).toEqual([]);
    });

    it('each licensed package has its exemption pinned to the version', () => {
        const exemptions = read('scripts/licence-exemptions.json') as Record<string, { version?: string; adr?: string }>;
        for (const name of LICENSED) {
            expect({ name, version: exemptions[name]?.version, adr: exemptions[name]?.adr }).toEqual({
                name,
                version: PINNED,
                adr: 'docs/adr/0001-code-provenance-and-licences.md',
            });
            expect(lock.packages[`node_modules/${name}`]?.license).toBe('SEE LICENSE IN LICENSE.md');
        }
    });

    it("the self-hosted assets' path names the pinned version", () => {
        expect(TLDRAW_VERSION).toBe(PINNED);
    });

    it("LicenseManager still requests the URL the CSP sink counts as tldraw's tracking", () => {
        // The hoisted copy, the only one the lockfile check above admits (its
        // exports map does not expose package.json to a resolver).
        expect(lock.packages['node_modules/@tldraw/editor']?.version).toBe(PINNED);
        const dir = path.join(REPO_ROOT, 'node_modules', '@tldraw', 'editor');
        const manager = fs.readFileSync(path.join(dir, 'dist-esm/lib/license/LicenseManager.mjs'), 'utf8');
        const assets = fs.readFileSync(path.join(dir, 'dist-esm/lib/utils/assets.mjs'), 'utf8');
        expect(manager).toContain('`${getDefaultCdnBaseUrl()}/watermarks/watermark-track.svg`');
        const cdn = /const CDN_BASE_URL = "([^"]+)";/.exec(assets)?.[1];
        expect(cdn).toBe('https://cdn.tldraw.com');
        expect(blockedKind(`${cdn}/${PINNED}/watermarks/watermark-track.svg`)).toBe('tldraw_tracking');
    });
});

describe('the detectors catch planted faults (they are not vacuous)', () => {
    it('refuses a 4.x tldraw, an unpinned patch, a nested copy, hosted sync and an unknown package', () => {
        expect(
            lockfileProblems({
                'node_modules/tldraw': { version: '4.0.0' },
                'node_modules/@tldraw/editor': { version: '3.15.7' },
                'node_modules/foo/node_modules/@tldraw/utils': { version: '3.14.0' },
                'node_modules/@tldraw/sync-core': { version: PINNED },
                'node_modules/@tldraw/new-thing': { version: PINNED },
                'node_modules/tldraw-like': { version: '9.0.0' },
                'node_modules/@tldraw/store': { version: PINNED },
            }),
        ).toEqual([
            'node_modules/tldraw: 4.0.0, not 3.15.6',
            'node_modules/@tldraw/editor: 3.15.7, not 3.15.6',
            'node_modules/foo/node_modules/@tldraw/utils: 3.14.0, not 3.15.6',
            "node_modules/@tldraw/sync-core: tldraw's hosted sync is not used",
            'node_modules/@tldraw/new-thing: @tldraw/new-thing is not a known tldraw package; read its licence and add it',
        ]);
    });

    it('refuses a range, a missing package and a direct @tldraw/* dependency', () => {
        expect(manifestProblems({ tldraw: '^3.15.6', '@tldraw/editor': '3.15.6' })).toEqual([
            'tldraw: declared ^3.15.6, not exactly 3.15.6',
            '@tldraw/assets: declared (missing), not exactly 3.15.6',
            '@tldraw/editor: declared directly; only tldraw and @tldraw/assets are',
        ]);
    });
});
