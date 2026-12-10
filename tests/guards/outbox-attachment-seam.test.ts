/**
 * Only the completed checklist record's send puts an attachment on an email
 * (sub-phase 4.5c; docs/porting/maps/4.5.md, "The outbox's attachment
 * reference"; owner decision 475, the one exception to decisions 130 and 364).
 *
 *   1. Of every `enqueueEmail(…)` call in `src/`, only those in
 *      `usecases/checklist-record-send.ts` name `attachmentId`, and that file
 *      enqueues only `CHECKLIST_RECORD_COMPLETED`.
 *   2. No module in `src/` writes `NotificationOutbox` (`notificationOutbox.`
 *      create, update or upsert) naming `attachmentId` but `enqueueEmail`'s own
 *      module (`notifications/enqueue.ts`).
 *   3. Only `processOutbox` resolves an attachment (`resolveOutboxAttachment`),
 *      after its claim.
 *
 * The database holds the rest (the CHECK `NotificationOutbox_attachment_type`
 * and the trigger `notification_outbox_attachment_is_record_pdf`). The
 * population comes from git; the detectors prove themselves against a planted
 * repository. Written fresh for Islestone.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';
import { codeOf } from '../helpers/source-blocks';

const SENDER = 'src/app-layer/usecases/checklist-record-send.ts';
const ENQUEUE = 'src/app-layer/notifications/enqueue.ts';
const PROCESS = 'src/app-layer/notifications/processOutbox.ts';

const isSource = (f: string) => /^src\/.*\.(ts|tsx)$/.test(f) && !f.endsWith('.d.ts');

/** Every call `name(` in `code`, its argument text bounded by balanced parentheses. */
function calls(code: string, name: string): string[] {
    const out: string[] = [];
    const re = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(code)) !== null) {
        let depth = 0;
        const start = m.index + m[0].length - 1;
        for (let j = start; j < code.length; j++) {
            if (code[j] === '(') depth++;
            else if (code[j] === ')' && --depth === 0) {
                out.push(code.slice(start, j + 1));
                break;
            }
        }
    }
    return out;
}

/** Files whose `enqueueEmail(` calls name an attachment. */
export function attachingSenders(root: string): string[] {
    return gitFiles(root)
        .filter(isSource)
        .filter((f) => calls(codeOf(fs.readFileSync(path.join(root, f), 'utf8')), 'enqueueEmail').some((c) => /\battachmentId\b/.test(c)))
        .sort();
}

/** Files that write an outbox row naming an attachment directly. */
export function directOutboxWriters(root: string): string[] {
    return gitFiles(root)
        .filter(isSource)
        .filter((f) => {
            const code = codeOf(fs.readFileSync(path.join(root, f), 'utf8'));
            return ['createMany', 'create', 'update', 'updateMany', 'upsert'].some((verb) => calls(code, `notificationOutbox.${verb}`).some((c) => /\battachmentId\b/.test(c)));
        })
        .sort();
}

/** Files that call the attachment's resolver. */
export function resolverCallers(root: string): string[] {
    return gitFiles(root)
        .filter(isSource)
        .filter((f) => calls(codeOf(fs.readFileSync(path.join(root, f), 'utf8')), 'resolveOutboxAttachment').length > 0)
        .filter((f) => !f.endsWith('outbox-attachment.ts'))
        .sort();
}

describe('GUARD: only the checklist record send attaches a file to an email', () => {
    it('only the send names an attachment on enqueueEmail', () => {
        expect(attachingSenders(REPO_ROOT)).toEqual([SENDER]);
    });

    it('the send enqueues the completed record email and no other type', () => {
        const code = codeOf(fs.readFileSync(path.join(REPO_ROOT, SENDER), 'utf8'));
        const types = calls(code, 'enqueueEmail').map((c) => /type:\s*'([A-Z_]+)'/.exec(c)?.[1] ?? '?');
        expect(types).toEqual(['CHECKLIST_RECORD_COMPLETED']);
    });

    it("no module writes an outbox row's attachment but enqueueEmail's own", () => {
        expect(directOutboxWriters(REPO_ROOT)).toEqual([ENQUEUE]);
    });

    it('only processOutbox resolves the attachment', () => {
        expect(resolverCallers(REPO_ROOT)).toEqual([PROCESS]);
    });
});

describe('the detectors catch planted faults (they are not vacuous)', () => {
    let dir: string;
    const write = (rel: string, body: string) => {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), body);
    };

    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-seam-'));
        execFileSync('git', ['init', '-q'], { cwd: dir, env: gitEnvFor() });
        write('src/a.ts', "await enqueueEmail(db, { type: 'X', payload: {}, attachmentId: id });\n");
        write('src/b.ts', "// enqueueEmail(db, { attachmentId })\nawait enqueueEmail(db, { type: 'Y', payload: { attachmentCount: 1 } });\n");
        write('src/c.ts', "await db.notificationOutbox.update({ where: { id }, data: { attachmentId: null } });\n");
        write('src/d.ts', "const r = await resolveOutboxAttachment(db, row);\n");
    });

    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('finds an attaching send and ignores a comment and a look-alike name', () => {
        expect(attachingSenders(dir)).toEqual(['src/a.ts']);
    });

    it('finds a direct outbox write and a resolver caller', () => {
        expect(directOutboxWriters(dir)).toEqual(['src/c.ts']);
        expect(resolverCallers(dir)).toEqual(['src/d.ts']);
    });
});
