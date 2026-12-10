/**
 * The PDF font is the file set ADR 0007 E12 admits, and nothing else
 * (sub-phase 4.5c; owner decisions 417 and 474).
 *
 * The licence gate (`scripts/licence-gate.mjs`) reads npm packages; the font
 * is taken as files, so this guard holds it instead, on E10's pattern
 * (`postgres-dictionary-pinned.test.ts`):
 *
 *   - every file git lists in `assets/fonts/noto-sans/` is recorded in its
 *     `font.json`, and every recorded file exists with the recorded sha256
 *     (`null`: the record itself);
 *   - the record holds exactly two font files, one regular and one bold, of
 *     one family, OFL-1.1, and its licence text;
 *   - ADR 0007 E12 states every hash and the source the record names, and
 *     the ADR is Accepted;
 *   - NOTICE carries the copyright and the licence's name, PROVENANCE.md the
 *     source commit, and only the worker image copies the directory.
 *
 * Changing the font is therefore an amendment to ADR 0007, never a file swap.
 * The drift detector proves itself against a planted repository.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';

const DIR = 'assets/fonts/noto-sans/';
const RECORD = `${DIR}font.json`;
const ADR = 'docs/adr/0007-third-party-licence-exceptions.md';

interface FontRecord {
    name: string;
    version: string;
    licence: string;
    adr: string;
    adrSection: string;
    copyright: string;
    source: { repository: string; commit: string; paths: Record<string, string>; releaseTag: string };
    files: Record<string, string | null>;
}

const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Differences between the files git lists under the directory and the record. */
function drift(root: string): string[] {
    const record = JSON.parse(fs.readFileSync(path.join(root, RECORD), 'utf8')) as FontRecord;
    const listed = gitFiles(root).filter((rel) => rel.startsWith(DIR)).map((rel) => rel.slice(DIR.length));
    const out: string[] = [];
    for (const name of listed) if (!(name in record.files)) out.push(`unrecorded file: ${name}`);
    for (const [name, hash] of Object.entries(record.files)) {
        if (!listed.includes(name)) {
            out.push(`recorded but missing: ${name}`);
            continue;
        }
        if (hash !== null && sha256(path.join(root, DIR, name)) !== hash) out.push(`hash differs: ${name}`);
    }
    return out;
}

/** The E12 section of ADR 0007. */
function e12(): string {
    const adr = fs.readFileSync(path.join(REPO_ROOT, ADR), 'utf8');
    const start = adr.indexOf('### E12');
    const end = adr.indexOf('\n### ', start + 1);
    return start === -1 ? '' : adr.slice(start, end === -1 ? undefined : end);
}

describe('the PDF font is pinned to ADR 0007 E12', () => {
    const record = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, RECORD), 'utf8')) as FontRecord;

    it('every file in assets/fonts/noto-sans/ is recorded, present and unchanged', () => {
        expect(drift(REPO_ROOT)).toEqual([]);
    });

    it('two font files of one family, a regular and a bold, and the licence: nothing else', () => {
        const fonts = Object.keys(record.files).filter((f) => /\.(ttf|otf|woff2?)$/i.test(f));
        expect(fonts.sort()).toEqual(['NotoSans-Bold.ttf', 'NotoSans-Regular.ttf']);
        for (const name of [...fonts, 'OFL.txt']) expect(record.files[name]).toMatch(/^[0-9a-f]{64}$/);
        expect(record.licence).toBe('OFL-1.1');
        expect(fs.readFileSync(path.join(REPO_ROOT, DIR, 'OFL.txt'), 'utf8')).toMatch(/SIL OPEN FONT LICENSE Version 1\.1/);
    });

    it('the record cites ADR 0007 E12, which is Accepted and states every hash and the source', () => {
        expect(record.adr).toBe(ADR);
        expect(record.adrSection).toBe('E12');
        const adr = fs.readFileSync(path.join(REPO_ROOT, ADR), 'utf8');
        expect(adr.split('\n')[2]).toMatch(/^Status: Accepted\b/);
        const section = e12();
        expect(section).not.toBe('');
        for (const hash of Object.values(record.files)) if (hash !== null) expect(section).toContain(hash);
        expect(section).toContain(record.source.commit);
        expect(section).toContain(record.copyright);
        expect(section).toContain(`${record.name} ${record.version}`);
    });

    it('NOTICE, PROVENANCE.md and the worker image carry it, and the app image does not', () => {
        const notice = fs.readFileSync(path.join(REPO_ROOT, 'NOTICE'), 'utf8');
        const provenance = fs.readFileSync(path.join(REPO_ROOT, 'PROVENANCE.md'), 'utf8');
        expect(notice).toContain('Copyright 2022 The Noto Project Authors');
        expect(notice).toContain('SIL Open Font License, Version 1.1');
        expect(provenance).toContain(record.source.commit);
        const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
        const worker = dockerfile.slice(dockerfile.indexOf('AS worker'));
        expect(worker).toContain('COPY --from=builder /app/assets/fonts ./assets/fonts');
        expect(dockerfile.slice(0, dockerfile.indexOf('AS worker'))).not.toContain('assets/fonts');
    });

    it('src/lib/pdf/fonts.ts names the two recorded files', () => {
        const fonts = fs.readFileSync(path.join(REPO_ROOT, 'src/lib/pdf/fonts.ts'), 'utf8');
        expect(fonts).toContain("'NotoSans-Regular.ttf'");
        expect(fonts).toContain("'NotoSans-Bold.ttf'");
        expect(fonts).toContain("'assets', 'fonts', 'noto-sans'");
    });
});

describe('the drift detector, against a planted repository', () => {
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'islestone-font-'));
        execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnvFor() });
        fs.mkdirSync(path.join(root, DIR), { recursive: true });
        for (const name of ['NotoSans-Regular.ttf', 'NotoSans-Bold.ttf', 'OFL.txt']) fs.writeFileSync(path.join(root, DIR, name), `${name}\n`);
        const files = Object.fromEntries(['NotoSans-Regular.ttf', 'NotoSans-Bold.ttf', 'OFL.txt'].map((n) => [n, sha256(path.join(root, DIR, n))]));
        fs.writeFileSync(path.join(root, RECORD), JSON.stringify({ files: { ...files, 'font.json': null } }));
    });

    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('passes the planted set as recorded', () => {
        expect(drift(root)).toEqual([]);
    });

    it('flags a changed, an added and a removed file', () => {
        fs.appendFileSync(path.join(root, DIR, 'NotoSans-Regular.ttf'), 'x');
        fs.writeFileSync(path.join(root, DIR, 'NotoSans-Italic.ttf'), 'x\n');
        fs.rmSync(path.join(root, DIR, 'NotoSans-Bold.ttf'));
        expect(drift(root).sort()).toEqual(['hash differs: NotoSans-Regular.ttf', 'recorded but missing: NotoSans-Bold.ttf', 'unrecorded file: NotoSans-Italic.ttf']);
    });
});
