/**
 * ClamAV is one image everywhere (sub-phase 4.4a; owner decision 450): the
 * production compose file, the local compose file, CI's Integration and E2E
 * services and the nightly's all run `clamav/clamav` at the same 1.4 tag and
 * the same index digest.
 *
 * Dependabot moves the digest in `deploy/` only (it watches the compose
 * directory, not the workflows). Upstream republished 1.4.7 under a new index
 * digest on 2026-12-10, and its pull request moved production alone: CI would
 * have gone on testing an image production no longer runs. This guard fails
 * on any second pin, on a reference without a digest, and on a tag outside
 * the 1.4 line.
 */
import fs from 'node:fs';
import path from 'node:path';

import { gitFiles, REPO_ROOT } from '../helpers/git-files';

/** Every place an image reference to `clamav/clamav` may sit. */
const SCANNED = /^(docker-compose[^/]*\.ya?ml|deploy\/.*\.ya?ml|\.github\/workflows\/.*\.ya?ml)$/;

/** The files that must carry the pin: production, local, CI and the nightly. */
const REQUIRED = [
    'deploy/docker-compose.prod.yml',
    'docker-compose.yml',
    '.github/workflows/ci.yml',
    '.github/workflows/perf.yml',
];

interface Pin {
    file: string;
    reference: string;
}

/** Every `clamav/clamav` image reference in the given files. */
export function clamavReferences(files: ReadonlyArray<{ file: string; text: string }>): Pin[] {
    const pins: Pin[] = [];
    for (const { file, text } of files) {
        for (const match of text.matchAll(/clamav\/clamav(?::[^\s"'`]*)?/g)) {
            pins.push({ file, reference: match[0] });
        }
    }
    return pins;
}

/** What is wrong with a set of references, as sentences; empty when it holds. */
export function pinProblems(pins: ReadonlyArray<Pin>): string[] {
    const problems: string[] = [];
    for (const pin of pins) {
        if (!/^clamav\/clamav:1\.4\.\d+@sha256:[0-9a-f]{64}$/.test(pin.reference)) {
            problems.push(`${pin.file}: ${pin.reference} is not a 1.4 tag pinned by its index digest`);
        }
    }
    const distinct = [...new Set(pins.map((pin) => pin.reference))];
    if (distinct.length > 1) problems.push(`different pins: ${distinct.join(', ')}`);
    return problems;
}

describe('the ClamAV image is pinned once, everywhere', () => {
    const files = gitFiles(REPO_ROOT)
        .filter((rel) => SCANNED.test(rel))
        .map((file) => ({ file, text: fs.readFileSync(path.join(REPO_ROOT, file), 'utf8') }));
    const pins = clamavReferences(files);

    it('names the image in production, locally, in CI and in the nightly', () => {
        const named = new Set(pins.map((pin) => pin.file));
        expect(REQUIRED.filter((file) => !named.has(file))).toEqual([]);
    });

    it('uses one 1.4 tag and one index digest', () => {
        expect(pinProblems(pins)).toEqual([]);
    });

    it('reports a second digest, a missing digest and another line (planted)', () => {
        const a = 'clamav/clamav:1.4.7@sha256:' + 'a'.repeat(64);
        const b = 'clamav/clamav:1.4.7@sha256:' + 'b'.repeat(64);
        const planted = clamavReferences([
            { file: 'one.yml', text: `image: ${a}\n` },
            { file: 'two.yml', text: `            ${b}\n` },
            { file: 'three.yml', text: 'image: clamav/clamav:1.4.7\n' },
            { file: 'four.yml', text: `image: clamav/clamav:1.5.0@sha256:${'c'.repeat(64)}\n` },
        ]);
        expect(planted).toHaveLength(4);
        const problems = pinProblems(planted);
        expect(problems).toEqual([
            'three.yml: clamav/clamav:1.4.7 is not a 1.4 tag pinned by its index digest',
            `four.yml: clamav/clamav:1.5.0@sha256:${'c'.repeat(64)} is not a 1.4 tag pinned by its index digest`,
            expect.stringContaining('different pins:'),
        ]);
        expect(pinProblems(clamavReferences([{ file: 'one.yml', text: a }, { file: 'two.yml', text: a }]))).toEqual([]);
    });
});
