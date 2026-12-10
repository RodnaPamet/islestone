/**
 * The audit gate's allowlist override is a TEST affordance, not a CI knob.
 *
 * `scripts/audit-gate.mjs` reads `AUDIT_ALLOWLIST_PATH` so its own tests can
 * point it at a fixture instead of the repo's real allowlist. The affordance
 * has an obvious abuse: set it in a workflow and the gate enforces whatever
 * file that names — an empty one passes every advisory while the gate still
 * prints PASSED.
 *
 * It parses YAML rather than grepping it: a COMMENT saying "never set
 * AUDIT_ALLOWLIST_PATH here" is not a setting, and `env:` is a mapping whose
 * keys a parser reads exactly.
 *
 * Copied from inflect-compliance (`tests/guards/audit-gate-allowlist-path-not-overridden.test.ts`
 * at 5528464, BUSL-1.1; PROVENANCE.md) for sub-phase 4.2a (owner decision
 * 386). Islestone's change: the workflows come from git (`gitFiles`), as
 * every guard's population does, never from a directory read.
 */
import { readFileSync } from 'fs';
import path from 'path';
import yaml from 'js-yaml';

import { gitFiles, REPO_ROOT } from '../helpers/git-files';
import { codeOf } from '../helpers/source-blocks';

const files = gitFiles(REPO_ROOT).filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f));

/** Every env-map KEY anywhere in a parsed workflow, at any nesting depth. */
function envKeysOf(node: unknown, out: string[] = []): string[] {
    if (node === null || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
        for (const item of node) envKeysOf(item, out);
        return out;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (key === 'env' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
            out.push(...Object.keys(value as Record<string, unknown>));
        }
        envKeysOf(value, out);
    }
    return out;
}

describe('AUDIT_ALLOWLIST_PATH stays out of CI', () => {
    it('found workflows to scan, and they parse — an empty scan passes vacuously', () => {
        expect(files.length).toBeGreaterThan(3);
        const parsed = files.map((f) => yaml.load(readFileSync(path.join(REPO_ROOT, f), 'utf8')));
        expect(parsed.filter((d) => d && typeof d === 'object').length).toBe(files.length);
    });

    it('no workflow sets AUDIT_ALLOWLIST_PATH in any env map', () => {
        const offenders = files.filter((f) => envKeysOf(yaml.load(readFileSync(path.join(REPO_ROOT, f), 'utf8'))).includes('AUDIT_ALLOWLIST_PATH'));
        expect({
            why:
                'Setting this in CI points the npm-audit gate at a file other than ' +
                'security/audit-allowlist.json — an empty one passes every advisory while the ' +
                "gate still prints PASSED. It exists for the gate's own tests only.",
            offenders,
        }).toEqual({ why: expect.any(String), offenders: [] });
    });

    it('the env walker actually finds env keys — proved, not assumed', () => {
        const synthetic = yaml.load('jobs:\n  a:\n    env:\n      FOO: "1"\n    steps:\n      - env:\n          BAR: "2"\n');
        expect(envKeysOf(synthetic).sort()).toEqual(['BAR', 'FOO']);
        const commented = yaml.load('jobs:\n  a:\n    # AUDIT_ALLOWLIST_PATH must never be set\n    env:\n      OK: "1"\n');
        expect(envKeysOf(commented)).toEqual(['OK']);
    });

    it('the gate still defaults to the repo allowlist when the variable is unset', () => {
        const gate = codeOf(readFileSync(path.join(REPO_ROOT, 'scripts', 'audit-gate.mjs'), 'utf8'));
        expect(gate).toMatch(/AUDIT_ALLOWLIST_PATH\s*\|\|\s*path\.join\(\s*ROOT,\s*'security'/);
    });

    it("CI's Audit job runs the gate, not a bare npm audit", () => {
        const ci = yaml.load(readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')) as {
            jobs: Record<string, { steps?: Array<{ run?: string }> }>;
        };
        const runs = (ci.jobs.audit?.steps ?? []).map((s) => s.run ?? '');
        expect(runs).toContain('node scripts/audit-gate.mjs');
        expect(runs.filter((r) => /\bnpm audit\b/.test(r))).toEqual([]);
    });
});
