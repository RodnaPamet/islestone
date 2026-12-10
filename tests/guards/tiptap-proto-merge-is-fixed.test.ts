/**
 * Every `@tiptap/core` in the tree resists GHSA-cp6q-959q-f8rh.
 *
 * tldraw 3.15.6 (sub-phase 4.2a) declares `@tiptap/* ^2.9.1`, and npm nests
 * 2.27.3 under `tldraw` and `@tldraw/editor` beside 4.1b's Tiptap 3 at the
 * root. Every 2.x below 2.27.3 is genuinely vulnerable to the advisory
 * (`mergeAttributes` turning an own `__proto__` key into inherited DOM
 * attributes); 2.27.3 carries the backported fix. A lockfile change, a dedupe
 * or a fresh resolve could drop the tree below it, and nothing else would
 * notice once the advisory metadata stops matching.
 *
 * The audit gate answers "does the advisory database list this version?"
 * (`scripts/audit-gate.mjs`, `security/audit-allowlist.json`, which records
 * why it holds no entry today). This answers "is the code actually fixed?",
 * and it executes rather than greps: the advisory's own attack shape runs
 * through the real `mergeAttributes` of every copy a consumer would load.
 *
 * When it goes red: a `@tiptap/core` below 2.27.3 has entered the tree. Do
 * not weaken this file. Raise the resolved version (an `overrides` entry
 * pinning `@tiptap/core` to `^2.27.3` under tldraw is the smallest fix).
 *
 * Copied from inflect-compliance (`tests/guards/tiptap-proto-merge-is-fixed.test.ts`
 * at 5528464, BUSL-1.1; PROVENANCE.md) for sub-phase 4.2a (owner decision
 * 386). Islestone's changes: this header, an unused constant removed and the
 * lint exception for the deliberate `require` of each resolved copy; the
 * test bodies are inflect's.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The packages that can each resolve their OWN `@tiptap/core`. Names, not
 * paths: a hand-built route encodes one hoisting outcome, while npm is free
 * to nest or dedupe differently on the next install.
 *
 * Asking Node's resolver instead is also the STRONGER question. A directory
 * walk finds copies that exist on disk; this finds the copy each consumer
 * would actually load, which is the one whose behaviour matters.
 */
const TIPTAP_CONSUMERS = ['tldraw', '@tldraw/editor'] as const;

/** The nearest `package.json` at or above a resolved entry point. */
function versionOf(entry: string): string {
    let dir = path.dirname(entry);
    for (let i = 0; i < 6; i++) {
        const pkg = path.join(dir, 'package.json');
        if (fs.existsSync(pkg)) {
            const parsed = JSON.parse(fs.readFileSync(pkg, 'utf8')) as {
                name?: string;
                version?: string;
            };
            // Skip a nested dist/package.json that only carries `type`.
            if (parsed.name === '@tiptap/core' && parsed.version) return parsed.version;
        }
        const up = path.dirname(dir);
        if (up === dir) break;
        dir = up;
    }
    return '(unknown)';
}

/**
 * Every `@tiptap/core` that something in this tree would actually load —
 * the root's own, plus whatever each consumer resolves for itself.
 */
function everyTiptapCore(): { version: string; entry: string; from: string }[] {
    const found: { version: string; entry: string; from: string }[] = [];
    const seen = new Set<string>();

    const add = (entry: string, from: string): void => {
        if (seen.has(entry)) return;
        seen.add(entry);
        found.push({ version: versionOf(entry), entry, from });
    };

    // The hoisted copy, as the repo's own source would load it.
    try {
        add(require.resolve('@tiptap/core'), '(root)');
    } catch {
        /* not installed at the root — the population assertion reports it */
    }

    // Each consumer's own copy, resolved FROM that consumer's directory so
    // Node applies the same nesting rules it would at runtime.
    for (const consumer of TIPTAP_CONSUMERS) {
        try {
            const consumerDir = path.dirname(require.resolve(consumer));
            add(require.resolve('@tiptap/core', { paths: [consumerDir] }), consumer);
        } catch {
            /* consumer absent, or resolves no tiptap of its own */
        }
    }

    return found;
}

/** Semver major.minor.patch compare, enough for the 2.27.3 floor. */
function below(version: string, floor: string): boolean {
    const a = version.split('-')[0].split('.').map(Number);
    const b = floor.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
        if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
    }
    return false;
}

const copies = everyTiptapCore();

describe('every @tiptap/core resists the mergeAttributes prototype attack', () => {
    it('the sweep reaches what tldraw resolves, not just the hoisted copy', () => {
        // The population control, and `length > 0` is NOT enough for it — the
        // root's hoisted @tiptap/core alone satisfies that while the copy
        // tldraw actually loads goes unchecked, and that copy is the only one
        // the allowlist entry is about.
        //
        // So the claim is specific: while tldraw is installed, its OWN
        // resolution must be among the copies swept. If tldraw ever stops
        // pulling a tiptap of its own, this fails and the exemption should be
        // re-examined rather than silently kept.
        expect(copies.length).toBeGreaterThan(0);

        let tldrawInstalled = true;
        try {
            require.resolve('tldraw');
        } catch {
            tldrawInstalled = false;
        }
        if (!tldrawInstalled) return;

        // Name the sources in the failure output — a bare count says nothing
        // about WHICH consumer went unchecked.
        expect(copies.map((c) => c.from)).toEqual(expect.arrayContaining(['tldraw']));
    });

    it('every resolved copy is at or above the 2.27.3 backport floor', () => {
        // The allowlist exemption rests on the resolved version carrying the
        // backport. Below 2.27.3 the advisory is REAL and the exemption is a
        // hole — this is the assertion that keeps those two cases apart.
        const stale = copies.filter((c) => below(c.version, '2.27.3'));
        expect(stale.map((c) => `${c.version} via ${c.from}`)).toEqual([]);
    });

    it.each(copies)('$version resolved from $from is not vulnerable', ({ entry }) => {
        // The copy at `entry` itself, loaded as Node would load it.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { mergeAttributes } = require(entry) as {
            mergeAttributes: (...objects: unknown[]) => Record<string, unknown>;
        };

        // The advisory's shape: an OWN `__proto__` key, which JSON.parse
        // produces and an object literal cannot.
        const payload = JSON.parse('{"__proto__":{"polluted":"yes"}}') as Record<string, unknown>;
        const merged = mergeAttributes({ class: 'x' }, payload);

        // 1. Object.prototype is untouched.
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
        // 2. The key landed as an OWN property instead of walking the chain.
        expect(Object.prototype.hasOwnProperty.call(merged, '__proto__')).toBe(true);
        // 3. The merged object's own prototype is unchanged.
        expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    });

    it('the attack shape is real — a naive merge DOES pollute', () => {
        // The positive control, and the reason the three assertions above mean
        // something. Without it, a payload that could never pollute anything
        // would satisfy this file just as well.
        const naive: Record<string, unknown> = {};
        const payload = JSON.parse('{"__proto__":{"controlPollution":"boom"}}') as Record<string, unknown>;
        for (const [k, v] of Object.entries(payload)) naive[k] = v;

        const polluted =
            ({} as Record<string, unknown>).controlPollution === 'boom' ||
            Object.getPrototypeOf(naive) !== Object.prototype;
        expect(polluted).toBe(true);

        // Leave no residue for the assertions above, whichever way it went.
        delete (Object.prototype as Record<string, unknown>).controlPollution;
    });
});
