/**
 * Tiptap's API comes through `@tiptap/react`, never `@tiptap/core`
 * (sub-phase 4.1b; ADR 0001 D3's note for 4.1; docs/porting/maps/4.1.md,
 * "Third-party packages"). tldraw 3.x (4.2) brings Tiptap 2, whose
 * `@tiptap/core` may be the one hoisted to `node_modules/@tiptap/core`; an
 * import of it from Islestone's code could then load Tiptap 2 beside the
 * editor's Tiptap 3, and the Dependabot hold 4.2 adds on transitive
 * `@tiptap/core` stays harmless only while nothing declares it.
 *
 *   - `package.json` declares no `@tiptap/core` and no `@tiptap-pro/*`;
 *   - no file git lists under `src/`, `scripts/` or `tests/` imports
 *     `@tiptap/core` (a `declare module` augmentation is not an import);
 *   - every declared `@tiptap/*` package is pinned to one exact version and
 *     the set moves together (each pins its core peer to its own version).
 */
import fs from 'node:fs';
import path from 'node:path';

import { gitFiles, REPO_ROOT } from '../helpers/git-files';

const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
const declared = { ...pkg.dependencies, ...pkg.devDependencies };

/** Files whose code imports `@tiptap/core` (import, export-from, require or import()). */
function coreImporters(files: Array<{ rel: string; text: string }>): string[] {
    const pattern = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]@tiptap\/core(?:\/[^'"]*)?['"]/m;
    return files.filter((f) => pattern.test(f.text)).map((f) => f.rel);
}

describe('Tiptap through @tiptap/react', () => {
    it('declares no @tiptap/core and no paid package', () => {
        expect(Object.keys(declared).filter((n) => n === '@tiptap/core' || n.startsWith('@tiptap-pro/'))).toEqual([]);
    });

    it('imports @tiptap/core nowhere', () => {
        const files = gitFiles(REPO_ROOT)
            .filter((rel) => /^(src|scripts|tests)\//.test(rel) && /\.(tsx?|mjs|js)$/.test(rel) && rel !== 'tests/guards/tiptap-through-react.test.ts')
            .map((rel) => ({ rel, text: fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8') }));
        expect(coreImporters(files)).toEqual([]);
    });

    it('pins the @tiptap set to one exact 3.x version (y-tiptap on its own line)', () => {
        const versions = Object.entries(declared).filter(([n]) => n.startsWith('@tiptap/') && n !== '@tiptap/y-tiptap');
        expect(versions.length).toBeGreaterThan(5);
        expect(new Set(versions.map(([, v]) => v)).size).toBe(1);
        expect(versions[0]![1]).toMatch(/^3\.\d+\.\d+$/);
        expect(declared['@tiptap/y-tiptap']).toMatch(/^\d+\.\d+\.\d+$/);
    });

    it('the detector sees each spelling, and not an augmentation (not vacuous)', () => {
        expect(
            coreImporters([
                { rel: 'a.ts', text: "import { Node } from '@tiptap/core';" },
                { rel: 'b.ts', text: "export * from '@tiptap/core';" },
                { rel: 'c.ts', text: "const c = require('@tiptap/core');" },
                { rel: 'd.ts', text: "await import('@tiptap/core/jsx-runtime');" },
                { rel: 'e.ts', text: "import '@tiptap/core';" },
                { rel: 'f.ts', text: "declare module '@tiptap/core' { interface X {} }" },
                { rel: 'g.ts', text: "import { Node } from '@tiptap/react';" },
            ]),
        ).toEqual(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts']);
    });
});
