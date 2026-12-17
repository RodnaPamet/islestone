/**
 * Every writer of a table a live view shows records a change notice
 * (sub-phase 4.3a; ADR 0005 §4 as amended for 4.3; owner decision 427).
 *
 *   1. Under `src/`, every function or method that writes one of the noticed
 *      tables (through its Prisma delegate's `create`, `createMany`,
 *      `update`, `updateMany`, `upsert`, `delete` or `deleteMany`, or in SQL
 *      with `INSERT INTO`, `UPDATE` or `DELETE FROM`) calls `recordNotice` in
 *      the same function, or is in `EXEMPT` with its reason. A new writer
 *      fails here until it records its notice or is exempted on purpose.
 *   2. `EXEMPT` holds no stale entry: an exempt function must still write.
 *   3. `publishChangeNotices` is called only by the collector and the 4.1b
 *      session-revocation path: writers record, they never publish.
 *   4. The three transaction wrappers bind a collector, and the read context
 *      binds a refusing one.
 *
 * `WorkItemTransition` is never written by code (its trigger writes it,
 * `rls-coverage.test.ts`'s `READ_ONLY_TABLES`), so it needs no notice of its
 * own: the item's change carries one.
 *
 * The population comes from git; the detectors prove themselves against a
 * planted repository.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import ts from 'typescript';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';
import { functionBodyOf } from '../helpers/source-blocks';

/** The Prisma delegates of the noticed tables, and the tables' SQL names. */
const NOTICED = {
    workItem: 'WorkItem',
    comment: 'Comment',
    workItemWatcher: 'WorkItemWatcher',
    workItemLink: 'WorkItemLink',
    workItemRelation: 'WorkItemRelation',
    workItemLabel: 'WorkItemLabel',
    customFieldValue: 'CustomFieldValue',
    project: 'Project',
    cycle: 'Cycle',
    milestone: 'Milestone',
    savedView: 'SavedView',
    workItemReviewRound: 'WorkItemReviewRound',
    workItemReviewStep: 'WorkItemReviewStep',
    workItemReviewer: 'WorkItemReviewer',
    notification: 'Notification',
    page: 'Page',
    // 4.4b: an item's attachments and its comments' (the `attachments` part of an item notice).
    attachment: 'Attachment',
    // 4.5b: checklists and records (the `checklist` and `checklistRecord` kinds).
    checklist: 'Checklist',
    checklistRecord: 'ChecklistRecord',
    checkResult: 'CheckResult',
    checklistSignOff: 'ChecklistSignOff',
    // 5.1b: automation rules (the `automationRule` kind).
    automationRule: 'AutomationRule',
} as const;

const WRITE_VERBS = /^(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)$/;
const SQL_WRITE = new RegExp(`\\b(UPDATE|INSERT\\s+INTO|DELETE\\s+FROM)\\s+"(${Object.values(NOTICED).join('|')})"(?=[\\s(]|$)`, 'i');

/** `file#function` → why it writes a noticed table without a notice. */
const EXEMPT: Record<string, string> = {
    'src/app-layer/repositories/WorkItemRepository.ts#hardDelete':
        "the purge of items soft-deleted WORK_ITEM_PURGE_DAYS ago: their `delete` notice went out with the soft delete, and no live view shows them since",
    'src/app-layer/repositories/WorkItemRepository.ts#hardDeleteProject':
        "a project's purge after its soft delete, whose `project` delete notice went out then",
    'src/app-layer/repositories/WorkItemRepository.ts#tombstoneProject':
        'the purge leaving a tombstone of a project already deleted (decision 281): no live view lists it',
    'src/app-layer/repositories/NotificationRepository.ts#deleteByIds':
        "the nightly retention purge of Done and long-read rows (2.7c): the bell's fallback poll and the Inbox's reads catch it, and nobody waits to see a purge",
    'src/app-layer/repositories/PageRepository.ts#purge':
        'the purge of pages soft-deleted long ago: their `page` delete notice went out with the soft delete',
    'src/app-layer/repositories/PageContentRepository.ts#store':
        "a page's content and `contentUpdatedAt`: the editor's own document carries the change to everyone in it, and the `page` kind names deletes, moves, scope and comments only (decisions 428 and 487)",
    'src/app-layer/repositories/ItemTextConversionRepository.ts#writeDescriptions':
        "the one-time rich-text conversion (4.1g, decision 373): a description's words and version do not change, only the column it is read from, so no view shows anything new",
    'src/app-layer/repositories/FileRepository.ts#purgeDeletedAttachmentsPage':
        "the purge of attachments removed ATTACHMENT_PURGE_DAYS ago (4.4a): their item's `attachments` notice went out with the removal, and no live view shows them since",
    'src/app-layer/repositories/AutomationRuleRepository.ts#recordOutcome':
        "the engine's own bookkeeping after each execution (its run of failures and last execution time, 5.1a): a notice per execution would flood the stream; the execution log refreshes on its own interval, and a hold that follows is noticed by `hold`",
    'src/app-layer/repositories/AutomationRuleRepository.ts#claimRecurringFire':
        "the recurring sweep's claim of a rule's next fire (5.1d): every 15 minutes it moves `nextFireAt` only; the fire's execution is what the page shows, and a notice per fire would ring every open Automations page each quarter hour",
    'src/app-layer/repositories/ItemTextConversionRepository.ts#writeComments':
        "the one-time rich-text conversion (4.1g, decision 373): a comment's words do not change, only the column it is read from, so no view shows anything new",
};

function sources(root: string): string[] {
    return gitFiles(root).filter((rel) => rel.startsWith('src/') && /\.tsx?$/.test(rel));
}

type Fn = ts.MethodDeclaration | ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;

function enclosingNamed(node: ts.Node): Fn | null {
    for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
        if (ts.isMethodDeclaration(p) || ts.isFunctionDeclaration(p)) return p;
        if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && p.parent && (ts.isVariableDeclaration(p.parent) || ts.isPropertyAssignment(p.parent))) return p;
    }
    return null;
}

function nameOf(fn: Fn, sf: ts.SourceFile): string {
    if ((ts.isMethodDeclaration(fn) || ts.isFunctionDeclaration(fn)) && fn.name) return fn.name.getText(sf);
    const parent = fn.parent;
    if (parent && (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent))) return parent.name.getText(sf);
    return '<anonymous>';
}

/** `file#function` → the noticed writes it makes, for every writer of a noticed table. */
function writers(root: string): Map<string, { writes: string[]; records: boolean }> {
    const out = new Map<string, { writes: string[]; records: boolean }>();
    for (const rel of sources(root)) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
        const visit = (node: ts.Node) => {
            let write: string | null = null;
            if (
                ts.isCallExpression(node) &&
                ts.isPropertyAccessExpression(node.expression) &&
                WRITE_VERBS.test(node.expression.name.text) &&
                ts.isPropertyAccessExpression(node.expression.expression) &&
                Object.hasOwn(NOTICED, node.expression.expression.name.text)
            ) {
                write = `${node.expression.expression.name.text}.${node.expression.name.text}`;
            } else if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node) || ts.isStringLiteral(node)) {
                const m = SQL_WRITE.exec(node.getText(sf));
                if (m) write = `${m[1]!.toUpperCase().replace(/\s+/g, ' ')} "${m[2]}"`;
            }
            if (write) {
                const fn = enclosingNamed(node);
                const key = `${rel}#${fn ? nameOf(fn, sf) : '<top level>'}`;
                const entry = out.get(key) ?? { writes: [], records: fn ? /\brecordNotice\(/.test(fn.getText(sf)) : false };
                if (!entry.writes.includes(write)) entry.writes.push(write);
                out.set(key, entry);
            }
            ts.forEachChild(node, visit);
        };
        visit(sf);
    }
    return out;
}

function unnoticed(root: string, exempt: Record<string, string>): string[] {
    return [...writers(root)].filter(([key, w]) => !w.records && !(key in exempt)).map(([key, w]) => `${key}: ${w.writes.join(', ')}`).sort();
}

function staleExemptions(root: string, exempt: Record<string, string>): string[] {
    const found = writers(root);
    return Object.keys(exempt).filter((key) => !found.has(key) || found.get(key)!.records).sort();
}

/** Files that call `publishChangeNotices`. */
function publishers(root: string): string[] {
    return sources(root).filter((rel) => {
        if (rel === 'src/lib/collab/notices.ts') return false;
        return /\bpublishChangeNotices\(/.test(fs.readFileSync(path.join(root, rel), 'utf8'));
    });
}

describe('the change-notice write seam', () => {
    it('every writer of a noticed table records its notice, or is exempt with a reason', () => {
        expect(unnoticed(REPO_ROOT, EXEMPT)).toEqual([]);
    });

    it('every exemption still names a writer that records nothing', () => {
        expect(staleExemptions(REPO_ROOT, EXEMPT)).toEqual([]);
        for (const reason of Object.values(EXEMPT)) expect(reason.length).toBeGreaterThan(40);
    });

    it('finds the writers it guards (the detector is not passing on an empty population)', () => {
        const found = writers(REPO_ROOT);
        expect(found.size).toBeGreaterThan(60);
        expect(found.get('src/app-layer/repositories/WorkItemRepository.ts#updateVersioned')?.records).toBe(true);
        expect(found.get('src/app-layer/notifications/assignment.ts#createAssignmentNotification')?.records).toBe(true);
    });

    it('writers record; only the collector and the session revocations publish', () => {
        expect(publishers(REPO_ROOT)).toEqual(['src/lib/live/collector.ts']);
        // `publishSessionRevocations` (4.1b) lives beside the publish function.
        expect(fs.readFileSync(path.join(REPO_ROOT, 'src/lib/collab/notices.ts'), 'utf8')).toMatch(/export async function publishSessionRevocations/);
    });

    it('the transaction wrappers bind a collector, and the read context refuses one', () => {
        const src = fs.readFileSync(path.join(REPO_ROOT, 'src/lib/db-context.ts'), 'utf8');
        for (const wrapper of ['withTenantDb', 'runInTenantContext', 'runInTenantJobContext']) {
            expect(functionBodyOf(src, wrapper)).toMatch(/withNotices\(/);
        }
        expect(functionBodyOf(src, 'runInTenantReadContext')).toMatch(/refuseNotices\(/);
    });
});

describe('the detectors, against a planted repository', () => {
    let root: string;

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'islestone-notice-write-seam-'));
        execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnvFor() });
        const plant = (rel: string, content: string) => {
            fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
            fs.writeFileSync(path.join(root, rel), content);
        };
        plant(
            'src/app-layer/repositories/Planted.ts',
            [
                'export class Planted {',
                '    static async good(db, ctx, id) {',
                '        await db.workItem.updateMany({ where: { id }, data: { title: "x" } });',
                '        recordNotice(db, ctx.tenantId, ...itemNotices("upsert", [id]));',
                '    }',
                '    static async quiet(db, ctx, id) {',
                '        return db.comment.update({ where: { id }, data: { body: "x" } });',
                '    }',
                '    static async raw(db, ctx) {',
                '        return db.$executeRaw`UPDATE "Milestone" SET "name" = ${"x"}`;',
                '    }',
                '    static async readOnly(db) {',
                '        return db.workItem.findMany({ take: 1 });',
                '    }',
                '    static async otherTable(db) {',
                '        return db.label.update({ where: { id: "l" }, data: {} });',
                '    }',
                '}',
                'export const arrow = async (db) => db.notification.createMany({ data: [] });',
            ].join('\n'),
        );
        plant('src/app-layer/usecases/direct.ts', 'export async function inline(ctx) {\n    return run(ctx, (db) => db.savedView.delete({ where: { id: "v" } }));\n}\n');
        plant('src/app-layer/usecases/publisher.ts', 'export async function eager() {\n    await publishChangeNotices("t", []);\n}\n');
    });

    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    it('flags every writer of a noticed table that records nothing, in methods, arrows, inline callbacks and SQL', () => {
        expect(unnoticed(root, {})).toEqual([
            'src/app-layer/repositories/Planted.ts#arrow: notification.createMany',
            'src/app-layer/repositories/Planted.ts#quiet: comment.update',
            'src/app-layer/repositories/Planted.ts#raw: UPDATE "Milestone"',
            'src/app-layer/usecases/direct.ts#inline: savedView.delete',
        ]);
    });

    it('an exemption silences its writer, and a stale one is flagged', () => {
        expect(unnoticed(root, { 'src/app-layer/repositories/Planted.ts#quiet': 'reason' })).not.toContain('src/app-layer/repositories/Planted.ts#quiet: comment.update');
        expect(staleExemptions(root, { 'src/app-layer/repositories/Planted.ts#good': 'r', 'src/gone.ts#x': 'r' })).toEqual([
            'src/app-layer/repositories/Planted.ts#good',
            'src/gone.ts#x',
        ]);
    });

    it('flags a writer that publishes itself', () => {
        expect(publishers(root)).toEqual(['src/app-layer/usecases/publisher.ts']);
    });
});
