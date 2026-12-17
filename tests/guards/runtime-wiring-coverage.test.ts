/**
 * Runtime-wiring FORWARD-LOCK: every executor job is scheduled or explicitly
 * on-demand.
 *
 * Code that exists but is never reached in production is the silent-failure
 * class this guards: a job registered in `executor-registry.ts` that is
 * neither scheduled in `schedules.ts` nor enqueued by anything runs never, and
 * nothing says so. A NEW executor job that is neither scheduled nor listed in
 * `ON_DEMAND_JOBS` with a reason fails CI — catching a cron that was written
 * but never wired. A schedule with no executor (a dangling schedule) fails
 * too, and an on-demand reason of the form "dispatched by …" must name a real
 * `enqueue(` site.
 *
 * Copied from inflect-compliance `tests/guardrails/runtime-wiring-coverage.test.ts`
 * at 5528464fc54a8681956f3b9ce23ca9c075f0420e, part (2) only: part (1), the
 * integration-bootstrap reachability, comes with the integration registry
 * (sub-phase 5.x). The two key rotations (sub-phase 1.5b) are the on-demand
 * jobs, and the detectors are proved against a planted registry and
 * schedule pair (an unwired executor, a dangling schedule, a reason naming no
 * enqueue site). Population from git (CLAUDE.md, "Guards").
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { codeOf } from '../helpers/source-blocks';
import { repoRelativeFiles } from '../helpers/repo-files';

const ROOT = path.resolve(__dirname, '../..');
// Comment-masked at the seam. Every harvest below must come from live code —
// a commented-out registration or a job name in prose vouches for nothing.
const read = (rel: string) => codeOf(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

/**
 * Executor jobs that run on-demand rather than on a cron — dispatched by a
 * scheduled fan-out job, an API route, or an admin action. Each carries a
 * reason. A new executor job must be scheduled OR added here deliberately.
 * A reason that says "dispatched by" is checked: some `enqueue(` site in
 * `src/` must name the job.
 */
const ON_DEMAND_JOBS: Readonly<Record<string, string>> = {
    'import-dry-run':
        "One import's dry run (sub-phase 5.5a, decision 731): enqueued by requestDryRun behind " +
        'POST /api/t/:slug/imports/:id/dry-run, and again by processImportWatchdog when it stalls.',
    'import-write':
        "One chunk of an import (sub-phase 5.5a, decision 735): enqueued by startImport and resumeImport, " +
        'by each chunk for the next (enqueueImportChunk) and by processImportWatchdog when the chain stalls.',
    'import-undo':
        "One import's undo (sub-phase 5.5a, decision 733): enqueued by undoImport behind POST /api/t/:slug/imports/:id/undo, " +
        'and by resumeImport after a failed undo.',
    'key-rotation':
        'Admin-triggered once per workspace after a master-key change: dispatched by ' +
        'the key-rotation usecase behind POST /api/t/:slug/admin/key-rotation.',
    'tenant-dek-rotation':
        "OWNER-triggered after a suspected compromise: dispatched by rotateTenantDek, " +
        'which swaps the DEK and enqueues the sweep (POST /api/t/:slug/admin/tenant-dek-rotation).',
    'intake-email-fetch':
        'One per inbound email delivery: dispatched by receiveInboundEmailEvent behind ' +
        'POST /api/intake/email/resend (sub-phase 2.6c).',
    'chat-channel-post':
        "One automation execution's post to one chat channel (sub-phase 5.4b, C13): enqueued by queueChatChannelPosts " +
        "from Notify's action after its bells commit, and again by runChatChannelPost itself after a 429 or a 5xx, at most three.",
    'chat-event':
        'One per Slack app_uninstalled or tokens_revoked event: dispatched by receiveSlackEvent behind ' +
        'POST /api/chat/slack/events, and by a Slack call refused for its credential (sub-phase 5.4a).',
    'chat-preview':
        'One per Slack link_shared event naming a work item: dispatched by receiveSlackEvent behind ' +
        'POST /api/chat/slack/events (sub-phase 5.4a, decision 708).',
    'chat-teardown':
        "One per disconnected Slack workspace: dispatched by disconnectChatConnection behind " +
        'DELETE /api/t/:slug/chat/connections/:id (sub-phase 5.4a, rule 25).',
    'comment-email-fetch':
        'One per emailed reply to a comment address and attempt: dispatched by receiveCommentEmailEvent behind ' +
        'POST /api/intake/email/resend and by the 15-minute comment-email-sweep (sub-phase 5.4d).',
    'calendar-sync-connection':
        "One connection's calendar push: dispatched by enqueueConnectionSync from the 15-minute " +
        'calendar-sync-dispatch, the connect callback and enqueueCalendarSync after a change (roadmap 3.3b, decision 233).',
    'calendar-teardown':
        "One connection's teardown (decision 239): dispatched by enqueueTeardowns after a disconnect, " +
        'a member removal, the switch turned off or the consent withdrawn, and by the dispatcher (roadmap 3.3b).',
    'file-check':
        "One upload's malware check (sub-phase 4.4a): dispatched by processFileCheckSweep every quarter hour " +
        "and by the check's own retry (processFileCheck); 4.4b's upload finish enqueues it too.",
    'file-recheck':
        "One held file's re-check (sub-phase 4.4c, decision 462): enqueued by POST /files/:attachmentId/recheck and its page twin " +
        '(requestFileRecheck), when a person who sees a held file asks.',
    'file-thumbnail':
        "One available image's thumbnail and stripped preview copy (sub-phase 4.4b, decisions 458 and 459): " +
        'dispatched by processFileCheck after a CLEAN check of a previewable image (afterFileCheck).',
    'checklist-record-pdf':
        "One completed checklist record's PDF (sub-phase 4.5c, decision 474): dispatched by completeChecklistRecord after its commit, " +
        "by the render's own retry, by processChecklistRecordPdfSweep every quarter hour, and as the one re-render after an UNCHECKED check.",
    'electrical-pack-pdf':
        "One electrical design canvas's documentation pack PDF (sub-phase 4.6g, decisions 408 and 417): enqueued by " +
        'POST /pages/:pageId/electrical-pdf when a person who may change the canvas asks for it.',
    'checklist-record-send':
        "One completed checklist record's bells and emails (sub-phase 4.5c, decision 475): dispatched by the file check's " +
        "continuation once the record's PDF check ended (afterChecklistRecordPdfCheck).",
    'automation-event-dispatch':
        'One automation event matched against the workspace\'s rules (sub-phase 5.1a): dispatched by the bus\'s ' +
        "BullMQ dispatcher (bullmqAutomationDispatcher) after the commit that recorded the event, and by a person's " +
        '"Run again" of one execution (retriggerAutomationExecution).',
    'webhook-delivery':
        "One attempt of one webhook delivery (sub-phase 5.2c, decision 656): dispatched by enqueueDeliveryAttempts after the commit " +
        'that queued the delivery (an event, "Send test", "Send again"), after a settle that plans the next attempt, and by the sweep.',
    'automation-rule-chain-dispatch':
        "A rule's Next rule or Otherwise rule (sub-phase 5.1a, decision 612): dispatched by the automation engine " +
        '(enqueueChainedRule) after an execution settles, with the rule\'s delay.',
};

function registeredExecutorJobsIn(src: string): string[] {
    return [...src.matchAll(/executorRegistry\.register\('([a-z0-9-]+)'/g)].map((m) => m[1]!).sort();
}

function scheduledJobsIn(src: string): string[] {
    return [...src.matchAll(/name:\s*'([a-z0-9-]+)'/g)].map((m) => m[1]!).sort();
}

function unwiredOf(executors: string[], scheduled: Set<string>, onDemand: Readonly<Record<string, string>>): string[] {
    return executors.filter((j) => !scheduled.has(j) && !(j in onDemand));
}

function danglingOf(executors: string[], scheduled: Set<string>): string[] {
    const execSet = new Set(executors);
    return [...scheduled].filter((j) => !execSet.has(j));
}

function unenqueuedOf(onDemand: Readonly<Record<string, string>>, dispatchers: readonly string[]): string[] {
    const out: string[] = [];
    for (const [job, reason] of Object.entries(onDemand)) {
        if (!/dispatched by/i.test(reason)) continue;
        const named = new RegExp(`['"\`]${job.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`);
        if (!dispatchers.some((src) => named.test(src))) out.push(`${job} — reason claims "${reason}"`);
    }
    return out;
}

describe('Runtime wiring forward-lock — every executor job is scheduled or explicitly on-demand', () => {
    const executors = registeredExecutorJobsIn(read('src/app-layer/jobs/executor-registry.ts'));
    const scheduled = new Set(scheduledJobsIn(read('src/app-layer/jobs/schedules.ts')));

    it('sanity — executors + schedules parsed', () => {
        expect(executors).toEqual(expect.arrayContaining(['health-check', 'notification-outbox-flush']));
        expect(scheduled.size).toBeGreaterThanOrEqual(2);
    });

    it('no executor job is unwired — new jobs must be scheduled or marked on-demand', () => {
        expect(unwiredOf(executors, scheduled, ON_DEMAND_JOBS)).toEqual([]);
    });

    it('no scheduled job lacks an executor (dangling schedule)', () => {
        expect(danglingOf(executors, scheduled)).toEqual([]);
    });

    it('every "dispatched by" reason names a real enqueue site', () => {
        const dispatchers = repoRelativeFiles()
            .filter((f) => f.startsWith('src/') && f.endsWith('.ts'))
            .map((f) => codeOf(fs.readFileSync(path.join(ROOT, f), 'utf8')))
            .filter((src) => /\benqueue\(/.test(src));
        expect(unenqueuedOf(ON_DEMAND_JOBS, dispatchers)).toEqual([]);
    });

    it('no stale on-demand entries — every listed job still has an executor', () => {
        const execSet = new Set(executors);
        expect(Object.keys(ON_DEMAND_JOBS).filter((j) => !execSet.has(j))).toEqual([]);
    });
});

describe('the detectors catch planted miswiring (they are not vacuous)', () => {
    const registry = codeOf(`
        executorRegistry.register('health-check', async () => r);
        executorRegistry.register('planted-unwired', async () => r);
        // executorRegistry.register('commented-out', async () => r);
    `);
    const schedules = codeOf(`
        export const SCHEDULED_JOBS = [
            { name: 'health-check', pattern: '*/2 * * * *' },
            { name: 'planted-dangling', pattern: '0 3 * * *' },
        ];
    `);
    const executors = registeredExecutorJobsIn(registry);
    const scheduled = new Set(scheduledJobsIn(schedules));

    it('reads live registrations only (a commented-out one vouches for nothing)', () => {
        expect(executors).toEqual(['health-check', 'planted-unwired']);
    });

    it('flags an executor that is neither scheduled nor on-demand', () => {
        expect(unwiredOf(executors, scheduled, {})).toEqual(['planted-unwired']);
        expect(unwiredOf(executors, scheduled, { 'planted-unwired': 'admin action' })).toEqual([]);
    });

    it('flags a schedule with no executor', () => {
        expect(danglingOf(executors, scheduled)).toEqual(['planted-dangling']);
    });

    it('flags a "dispatched by" reason that no enqueue site backs', () => {
        const onDemand = { 'planted-unwired': 'dispatched by some-dispatcher' };
        expect(unenqueuedOf(onDemand, [codeOf("enqueue('other-job', {});")])).toHaveLength(1);
        expect(unenqueuedOf(onDemand, [codeOf("enqueue('planted-unwired', {});")])).toEqual([]);
    });
});
