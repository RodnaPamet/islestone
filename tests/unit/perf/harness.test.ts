/**
 * The latency harness's rules (Hardening H2b; `scripts/perf/lib.mjs`,
 * `scripts/perf/run.mjs`, `scripts/perf/budgets.json`; docs/performance.md,
 * "Latency"; owner decisions 167 to 169).
 *
 * The harness is trusted to say three things: that a run measured something
 * (a run that did not is red everywhere), that a budget was missed only
 * after the tolerance and a re-run (the nightly), and that the budgets are
 * the owner's table or below it. Each is shown to refuse here.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { AUTOMATION_JOB_NAMES, automationSampleDone, budgetProblems, JOB_QUEUE_NAME, pauseJobQueue, releaseJobQueue, judge, judgeRatios, knownFindingAt, refusalsOf, renderMarkdown, summarise, takeSamples, timelineAnswerCounts, TIMELINE_WIRE_FORMAT as HARNESS_WIRE_FORMAT, verdictOf, type Attempt, type Budgets, type ScenarioResult } from '../../../scripts/perf/lib.mjs';
import type { TimelineData } from '@/lib/work-items/timeline';
import { encodeTimeline, TIMELINE_WIRE_FORMAT } from '@/lib/work-items/timeline-wire';
import { functionBodyOf } from '../../helpers/source-blocks';
import { TIME_TOTALS_LIMITS } from '@/lib/time/totals';
import { QUEUE_NAME, type JobName } from '@/app-layer/jobs/types';

const ROOT = path.resolve(__dirname, '../../..');
const budgets = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/perf/budgets.json'), 'utf8')) as Budgets;
const runSource = fs.readFileSync(path.join(ROOT, 'scripts/perf/run.mjs'), 'utf8');

/**
 * Decision 167's table (docs/porting/maps/H2.md part 1.4), and for the
 * timeline H3's (docs/porting/maps/3.1.md, "Performance"), and for the
 * roadmap 3.2c's (docs/porting/maps/3.2.md, "The read"), and for time 3.4's
 * in decision 167's terms (docs/porting/maps/3.4.md, "Performance": a week
 * at the list's first page, an item's time p95 200, the totals at the board
 * load's, adding time at a write's), and for the workload read and the
 * time-off write 3.5's (docs/porting/maps/3.5.md, "Performance"; the write
 * at the other writes' 400 ms), and for analytics 3.6a's
 * (docs/porting/maps/3.6.md, "Performance"; and 3.6d's layout write at
 * the writes' 400 ms): the ceiling of every budget. A
 * budget may go down; it never goes above these.
 */
const DECIDED: Record<string, Record<'10k' | '100k', { p50?: number; p95: number }>> = {
    'list-project': { '10k': { p50: 80, p95: 200 }, '100k': { p50: 100, p95: 250 } },
    'list-workspace-due': { '10k': { p50: 120, p95: 300 }, '100k': { p50: 180, p95: 450 } },
    'list-custom-field-sort': { '10k': { p50: 150, p95: 350 }, '100k': { p50: 250, p95: 600 } },
    'list-q': { '10k': { p50: 150, p95: 350 }, '100k': { p50: 250, p95: 600 } },
    'board-column': { '10k': { p50: 80, p95: 200 }, '100k': { p50: 100, p95: 250 } },
    'board-load': { '10k': { p50: 250, p95: 500 }, '100k': { p50: 300, p95: 700 } },
    search: { '10k': { p50: 100, p95: 250 }, '100k': { p50: 200, p95: 500 } },
    detail: { '10k': { p50: 50, p95: 120 }, '100k': { p50: 50, p95: 120 } },
    'detail-sheet': { '10k': { p50: 150, p95: 350 }, '100k': { p50: 150, p95: 350 } },
    'my-work': { '10k': { p50: 300, p95: 600 }, '100k': { p50: 400, p95: 800 } },
    timeline: { '10k': { p50: 400, p95: 900 }, '100k': { p50: 400, p95: 900 } },
    roadmap: { '10k': { p50: 300, p95: 700 }, '100k': { p50: 300, p95: 700 } },
    workload: { '10k': { p50: 250, p95: 600 }, '100k': { p50: 400, p95: 900 } },
    'time-off-set': { '10k': { p95: 400 }, '100k': { p95: 400 } },
    // 3.6a's (docs/porting/maps/3.6.md, "Performance"): the workspace's throughput and the largest project's flow.
    'analytics-throughput': { '10k': { p50: 200, p95: 400 }, '100k': { p50: 200, p95: 400 } },
    'analytics-flow': { '10k': { p50: 350, p95: 700 }, '100k': { p50: 350, p95: 700 } },
    // Decision 337 (3.6b): time waiting in the largest project, at the flow's budget.
    'analytics-waiting': { '10k': { p50: 350, p95: 700 }, '100k': { p50: 350, p95: 700 } },
    // 3.6c's: the largest project's forecast.
    'analytics-forecast': { '10k': { p50: 250, p95: 500 }, '100k': { p50: 250, p95: 500 } },
    create: { '10k': { p95: 400 }, '100k': { p95: 400 } },
    edit: { '10k': { p95: 400 }, '100k': { p95: 400 } },
    move: { '10k': { p95: 400 }, '100k': { p95: 400 } },
    reorder: { '10k': { p95: 400 }, '100k': { p95: 400 } },
    'bulk-state': { '10k': { p95: 2000 }, '100k': { p95: 2000 } },
    'time-week': { '10k': { p50: 80, p95: 200 }, '100k': { p50: 100, p95: 250 } },
    'time-item': { '10k': { p50: 80, p95: 200 }, '100k': { p50: 80, p95: 200 } },
    'time-totals': { '10k': { p50: 250, p95: 500 }, '100k': { p50: 300, p95: 700 } },
    'time-add': { '10k': { p95: 400 }, '100k': { p95: 400 } },
    // 3.6d's: a dashboard's layout write, at the other writes' 400 ms.
    'dashboard-widgets-set': { '10k': { p95: 400 }, '100k': { p95: 400 } },
    // 4.3a's (docs/porting/maps/4.3.md, "Load and scale", decision 440).
    'stream-connect': { '10k': { p50: 80, p95: 250 }, '100k': { p50: 80, p95: 250 } },
    'notice-place': { '10k': { p50: 60, p95: 150 }, '100k': { p50: 80, p95: 200 } },
    'notice-delivery': { '10k': { p50: 150, p95: 500 }, '100k': { p50: 150, p95: 500 } },
    'notice-fanout': { '10k': { p95: 1000 }, '100k': { p95: 1000 } },
    // Decision 506 (4.2b; docs/porting/maps/4.2.md, "Decided by the owner (4.2b)"): about twice its first measurement.
    'canvas-open': { '10k': { p50: 150, p95: 300 }, '100k': { p50: 150, p95: 300 } },
    // 4.2c's (docs/porting/maps/4.2.md, "Performance"): ten items from a canvas's shapes in one create, proposed from
    // its first measurement and reported, not enforced, until the owner settles question 511.
    'canvas-create-items-10': { '10k': { p95: 1000 }, '100k': { p95: 1000 } },
    // Decision 777 (5.1d; docs/porting/maps/5.1.md, "Decided by the owner (5.1d)"), replacing decision 752's p50 400 /
    // p95 800, which was set on a figure that counted the seed's rules' executions too: the ten rules' executions after
    // one update with the seed's workspace rules running as well (about 16 an update), from the measurement after
    // decisions 778 and 779 (p50 622, p95 818 ms) rounded up. Raised for this scenario alone; reported, not enforced,
    // until the nightly 100k run has measured it.
    'automation-dispatch': { '10k': { p50: 700, p95: 900 }, '100k': { p50: 700, p95: 900 } },
    // 4.4b's (docs/porting/maps/4.4.md, "Performance (H2's rules)"), in decision 167's terms: an item's attachments
    // at the detail's budget, the palette's file-name search at the search's.
    'attachments-list': { '10k': { p50: 50, p95: 120 }, '100k': { p50: 50, p95: 120 } },
    'search-files': { '10k': { p50: 100, p95: 250 }, '100k': { p50: 200, p95: 500 } },
    // 4.4c's (decisions 519 and 531; docs/porting/maps/4.4.md, "Decided by the owner (4.4c)"): an upload's start at
    // the other writes' 400 ms, a file's preview at 80 / 200 ms, both enforced like the others.
    'upload-start': { '10k': { p95: 400 }, '100k': { p95: 400 } },
    'file-preview': { '10k': { p50: 80, p95: 200 }, '100k': { p50: 80, p95: 200 } },
    // 4.5b's (docs/porting/maps/4.5.md, "Performance"), in decision 167's terms: the records list at the list's
    // budget, a 300-check record at the detail sheet's, a result's write at the writes' 400 ms.
    'checklist-records-list': { '10k': { p50: 80, p95: 200 }, '100k': { p50: 100, p95: 250 } },
    'checklist-record-open': { '10k': { p50: 150, p95: 350 }, '100k': { p50: 150, p95: 350 } },
    'check-result-save': { '10k': { p95: 400 }, '100k': { p95: 400 } },
    // Decision 559 (issue #166): the time export, measured first; its 10 s is provisional, the time above which an
    // issue is opened, until the nightly 100k run has measured it and its budget is set from that.
    'time-export': { '10k': { p95: 10_000 }, '100k': { p95: 10_000 } },
};
const DECIDED_BROWSER: Record<string, number> = { list: 1300, board: 2000, detail: 600, timeline: 2000 };
/**
 * The answer size budgets, in KB of 1,024 bytes: the timeline's 5,000 items
 * (docs/porting/maps/3.1.md, "Performance"), 1.5 MB uncompressed and, by
 * decision 420, 400 KB gzipped. Decision 420 raised 3.1's 250 KB when it
 * closed issue #73, the one size budget the owner raised rather than meet; a
 * size budget, like the others, only goes down from here.
 */
const DECIDED_ANSWER_KB: Record<string, { raw: number; gzip: number }> = { timeline: { raw: 1536, gzip: 400 } };

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const summaryOf = (p50: number, p95: number) => ({ count: 200, p50, p95, p99: p95, min: 1, max: p95, mean: p50 });
const attempt = (over: Partial<Attempt> = {}): Attempt => ({ samples: 200, ok: 200, statuses: { 200: 200 }, problems: [], summary: summaryOf(40, 90), verdict: null, ...over });
const scenario = (budget: { p50?: number; p95: number }, extra: Record<string, unknown> = {}) => ({ label: 'x', budgets: { '10k': budget, '100k': budget }, ...extra });

describe('budgets.json', () => {
    it('is sound', () => {
        expect(budgetProblems(budgets)).toEqual([]);
    });

    it('names every decided scenario, and none above its decided budget (a budget only goes down)', () => {
        expect(Object.keys(budgets.scenarios).sort()).toEqual(Object.keys(DECIDED).sort());
        const above: string[] = [];
        for (const [id, shapes] of Object.entries(DECIDED)) {
            for (const shape of ['10k', '100k'] as const) {
                const b = budgets.scenarios[id]!.budgets[shape]!;
                const d = shapes[shape];
                if (b.p95 > d.p95) above.push(`${id} ${shape} p95`);
                if (d.p50 !== undefined && (b.p50 === undefined || b.p50 > d.p50)) above.push(`${id} ${shape} p50`);
            }
        }
        expect(above).toEqual([]);
        for (const [id, target] of Object.entries(DECIDED_BROWSER)) expect({ id, within: budgets.browser.scenarios[id]!.p95 <= target }).toEqual({ id, within: true });
        // Every decided answer size is budgeted, at or below its ceiling, and nothing else carries one.
        expect(Object.entries(budgets.scenarios).filter(([, b]) => b.answerKB).map(([id]) => id).sort()).toEqual(Object.keys(DECIDED_ANSWER_KB).sort());
        for (const [id, d] of Object.entries(DECIDED_ANSWER_KB)) {
            const a = budgets.scenarios[id]!.answerKB!;
            expect({ id, raw: a.raw <= d.raw, gzip: a.gzip <= d.gzip }).toEqual({ id, raw: true, gzip: true });
        }
        expect(budgets.tolerance).toBeLessThanOrEqual(0.25);
        expect(budgets.reruns).toBeLessThanOrEqual(1);
        expect(budgets.samples).toBeGreaterThanOrEqual(200);
        expect(budgets.browser.runs).toBeGreaterThanOrEqual(20);
    });

    it('keeps the two ratio rules of the map (detail 1.2x, a first page 1.5x)', () => {
        expect((budgets.ratios ?? []).map((r) => [r.scenario, r.metric, r.max])).toEqual([
            ['detail', 'p95', 1.2],
            ['list-project', 'p95', 1.5],
        ]);
    });

    it('refuses an unsound file', () => {
        expect(budgetProblems({ ...budgets, tolerance: 2 })).toContain('tolerance must be a fraction in [0, 1)');
        expect(budgetProblems({ ...budgets, scenarios: { a: { label: 'a', budgets: { '10k': { p95: 10 } } } } })).toContain('a: no budget for 100k');
        expect(budgetProblems({ ...budgets, scenarios: { a: scenario({ p50: 20, p95: 10 }) } })).toContain('a 10k: p50 must be positive and at most p95');
        expect(budgetProblems({ ...budgets, scenarios: { a: scenario({ p95: 10 }, { enforced: false }) } })).toContain('a: a scenario that is not enforced says why (reportedBecause)');
        expect(budgetProblems({ ...budgets, ratios: [{ scenario: 'nope', metric: 'p95', max: 1.2 }] })).toContain('ratio: unknown scenario nope');
        const sizeProblem = 'a: an answer size budget names its raw and gzipped KB (gzip at most raw) and why';
        expect(budgetProblems({ ...budgets, scenarios: { a: scenario({ p95: 10 }, { answerKB: { raw: 100, gzip: 200, why: 'gzipped above raw, for this test' } }) } })).toContain(sizeProblem);
        expect(budgetProblems({ ...budgets, scenarios: { a: scenario({ p95: 10 }, { answerKB: { raw: 100, gzip: 50, why: 'x' } }) } })).toContain(sizeProblem);
        expect(budgetProblems({ ...budgets, scenarios: { a: scenario({ p95: 10 }, { answerKB: { raw: 100, why: 'no gzipped budget, for this test' } }) } })).toContain(sizeProblem);
    });

    it('enforces the timeline read, issue #73 being closed by decision 420', () => {
        const t = budgets.scenarios.timeline!;
        expect(t.enforced).not.toBe(false);
        expect(t.reportedBecause).toBeUndefined();
        expect(t.knownFinding).toBeUndefined();
    });

    it("enforces 4.4c's two file scenarios at the budgets decision 531 set (nightly at 100k)", () => {
        for (const id of ['upload-start', 'file-preview']) {
            const s = budgets.scenarios[id]!;
            expect({ id, enforced: s.enforced, reportedBecause: s.reportedBecause, knownFinding: s.knownFinding }).toEqual({ id, enforced: undefined, reportedBecause: undefined, knownFinding: undefined });
        }
        expect(budgets.scenarios['upload-start']!.budgets).toEqual({ '10k': { p95: 400 }, '100k': { p95: 400 } });
        expect(budgets.scenarios['file-preview']!.budgets).toEqual({ '10k': { p50: 80, p95: 200 }, '100k': { p50: 80, p95: 200 } });
        expect(budgets.scenarios['upload-start']!.write).toBe(true);
    });

    it("enforces 4.3a's four live-update scenarios, as decision 440 says (nightly at 100k)", () => {
        for (const id of ['stream-connect', 'notice-place', 'notice-delivery', 'notice-fanout']) {
            const s = budgets.scenarios[id]!;
            expect({ id, enforced: s.enforced, reportedBecause: s.reportedBecause, knownFinding: s.knownFinding }).toEqual({ id, enforced: undefined, reportedBecause: undefined, knownFinding: undefined });
        }
    });

    it('reports the time export and does not enforce it until the nightly has measured it (decision 559), within the export\'s own limits', () => {
        const s = budgets.scenarios['time-export']!;
        expect(s.enforced).toBe(false);
        expect(s.reportedBecause).toMatch(/decision 559/);
        expect(s.write).toBeUndefined();
        expect(Number(/const TIME_EXPORT_RANGE_DAYS = ([\d_]+);/.exec(runSource)?.[1]?.replace(/_/g, ''))).toBe(TIME_TOTALS_LIMITS.rangeDays);
        expect(Number(/const TIME_EXPORT_ROWS_MAX = ([\d_]+);/.exec(runSource)?.[1]?.replace(/_/g, ''))).toBe(TIME_TOTALS_LIMITS.exportRowsMax);
    });

    it('run.mjs runs every scenario budgets.json names, and no other', () => {
        const body = functionBodyOf(runSource, 'scenarioRunners');
        const keys = [...body.matchAll(/^ {8}(?:'([a-z0-9-]+)'|([a-z][a-zA-Z0-9]*)):\s/gm)].map((m) => m[1] ?? m[2]);
        expect(keys.sort()).toEqual(Object.keys(budgets.scenarios).sort());
        const browserBody = functionBodyOf(runSource, 'runBrowser');
        const browserKeys = [...browserBody.matchAll(/^ {8}([a-z]+): async \(page\)/gm)].map((m) => m[1]);
        expect(browserKeys.sort()).toEqual(Object.keys(budgets.browser.scenarios).sort());
    });

    it('marks the writes, which run after every read so their rows and vacuum never sit under a read', () => {
        expect(Object.entries(budgets.scenarios).filter(([, b]) => b.write).map(([id]) => id).sort()).toEqual(['automation-dispatch', 'bulk-state', 'canvas-create-items-10', 'check-result-save', 'create', 'dashboard-widgets-set', 'edit', 'move', 'notice-delivery', 'notice-fanout', 'reorder', 'time-add', 'time-off-set', 'upload-start']);
        const main = runSource.slice(runSource.indexOf('// ── Main'));
        expect(main.indexOf('await runApi(world, false)')).toBeGreaterThan(0);
        expect(main.indexOf('await runApi(world, false)')).toBeLessThan(main.indexOf('await runBrowser('));
        expect(main.indexOf('await runBrowser(')).toBeLessThan(main.indexOf('await runApi(world, true)'));
    });

    it("notice-fanout holds 300 streams under the per-person cap, from accounts the 10k seed gives a password (4.3a)", () => {
        const accounts = Number(/const FANOUT_ACCOUNTS = (\d+);/.exec(runSource)?.[1]);
        const perAccount = Number(/const FANOUT_STREAMS_PER_ACCOUNT = (\d+);/.exec(runSource)?.[1]);
        expect(accounts * perAccount).toBe(300);
        expect(perAccount).toBe(10); // NOTICE_STREAM_CAPS.perPerson, decision 437
        const shapes = fs.readFileSync(path.join(ROOT, 'scripts/seed-scale/shapes.ts'), 'utf8');
        const members10k = Number(/'10k': \{[^}]*members: (\d+)/.exec(shapes)?.[1]);
        // The owner and the first members, the heavy member left out (its own streams count against its cap).
        expect(accounts).toBeLessThanOrEqual(members10k);
        expect(runSource).toMatch(/\.filter\(\(a\) => a !== email\)/);
        // Every member's account carries the seed's password, not only the heavy member's.
        const seed = fs.readFileSync(path.join(ROOT, 'scripts/seed-scale/workspace.ts'), 'utf8');
        expect(seed).toMatch(/name: `Seed Member \$\{k\}`, passwordHash \}/);
    });

    it("signs in with the seed's own password", () => {
        const seed = fs.readFileSync(path.join(ROOT, 'scripts/seed-scale/workspace.ts'), 'utf8');
        const seedPassword = /export const SEED_PASSWORD = '([^']+)'/.exec(seed)?.[1];
        const harnessPassword = /export const SEED_PASSWORD = '([^']+)'/.exec(runSource)?.[1];
        expect(seedPassword).toBeDefined();
        expect(harnessPassword).toBe(seedPassword);
    });
});

describe('summarise', () => {
    it('reads percentiles from the samples', () => {
        const s = summarise(range(100));
        expect(s.count).toBe(100);
        expect(s.p50).toBeCloseTo(50, 0);
        expect(s.p95).toBeCloseTo(95, 0);
        expect(s.min).toBeCloseTo(1, 1);
        expect(s.max).toBeCloseTo(100, 0);
    });

    it('measures nothing from nothing', () => {
        expect(summarise([])).toEqual({ count: 0, p50: null, p95: null, p99: null, min: null, max: null, mean: null });
        expect(summarise([Number.NaN, -1]).count).toBe(0);
    });
});

describe('a run that measured nothing is refused (decision 168)', () => {
    it('refuses failed or signed-out samples, an empty histogram and a refused response', () => {
        expect(refusalsOf(attempt())).toEqual([]);
        expect(refusalsOf(attempt({ ok: 3, statuses: { 200: 3, 401: 197 } }))).toEqual(['3 of 200 samples succeeded (statuses: 200×3, 401×197)']);
        expect(refusalsOf(attempt({ ok: 0, statuses: {}, summary: summarise([]) }))).toEqual(['0 of 200 samples succeeded (statuses: none)', 'nothing was measured']);
        expect(refusalsOf(attempt({ problems: ['a list answered no rows'] }))).toEqual(['a list answered no rows']);
    });

    it('fails the run whatever the latency and whether or not budgets are enforced', () => {
        const scenarios: Record<string, ScenarioResult> = { a: { label: 'a', attempts: [attempt({ ok: 199 })] } };
        expect(verdictOf({ scenarios, enforce: false }).failed).toBe(true);
        expect(verdictOf({ scenarios, enforce: true }).refused.map((r) => r.id)).toEqual(['a']);
    });
});

describe('a sample that says stop ends its scenario (5.1d, automation-dispatch)', () => {
    // CI's run 50059713577 spent 55 samples × 30 s waiting on a worker whose queue was behind:
    // a stopped scenario ends at once and is refused for the samples it did not take.
    it('takes every sample while none says stop', async () => {
        const runs: number[] = [];
        const r = await takeSamples(async (run) => (runs.push(run), { ok: true, status: 200, ms: 10 + run, problem: null }), { samples: 3, warmup: 2 });
        expect(runs).toEqual([0, 1, 2, 3, 4]);
        expect(r).toMatchObject({ ok: 3, statuses: { 200: 3 }, stopped: false, times: [12, 13, 14], problems: [] });
    });

    it('stops after the sample that says stop, so the run is refused instead of waiting out every sample', async () => {
        let calls = 0;
        const r = await takeSamples(
            async (run) => {
                calls++;
                return run < 3 ? { ok: true, status: 200, ms: 5, problem: null } : { ok: false, status: 'error', ms: Number.NaN, problem: '0 of 10 executions finished in 30 s', stop: true };
            },
            { samples: 50, warmup: 1 },
        );
        expect(calls).toBe(4);
        expect(r.stopped).toBe(true);
        expect(r.problems).toEqual(['0 of 10 executions finished in 30 s', 'stopped after 3 of 50 samples']);
        const refused = refusalsOf({ ok: r.ok, samples: r.samples, statuses: r.statuses, summary: summarise(r.times), problems: r.problems });
        expect(refused[0]).toBe('2 of 50 samples succeeded (statuses: 200×2, error×1)');
    });

    it('stops in the warm-up too, taking no sample', async () => {
        let calls = 0;
        const r = await takeSamples(async () => (calls++, { ok: false, status: 'error', ms: Number.NaN, problem: 'behind', stop: true }), { samples: 50, warmup: 5 });
        expect(calls).toBe(1);
        expect(r).toMatchObject({ ok: 0, stopped: true, problems: ['behind', 'stopped in the warm-up, at run 1 of 5'] });
        expect(refusalsOf({ ok: r.ok, samples: r.samples, statuses: r.statuses, summary: summarise(r.times), problems: r.problems })).toContain('nothing was measured');
    });

    it('counts a runner that throws as a failed sample and goes on', async () => {
        const r = await takeSamples(async (run) => {
            if (run === 1) throw new Error('socket hang up');
            return { ok: true, status: 200, ms: 1, problem: null };
        }, { samples: 3, warmup: 0 });
        expect(r).toMatchObject({ ok: 2, statuses: { 200: 2, error: 1 }, problems: ['socket hang up'], stopped: false });
    });
});

describe("automation-dispatch's sample counts only its own rules' executions (5.1d)", () => {
    const ruleIds = ['r1', 'r2', 'r3'];
    const row = (id: string, ruleId: string, status = 'SUCCEEDED', entityId = 'item') => ({ id, ruleId, entityId, status });

    it('is not done while any of its rules has not finished, whatever else ran on the item', () => {
        // The seed's workspace rules run on the same update: three of theirs finished, one of the scenario's running.
        const rows = [row('s1', 'seed-a'), row('s2', 'seed-b'), row('s3', 'seed-c'), row('e1', 'r1'), row('e2', 'r2'), row('e3', 'r3', 'RUNNING')];
        expect(automationSampleDone(rows, { itemId: 'item', ruleIds, seen: new Set() })).toEqual({ done: null, finished: 2 });
    });

    it('is done when each rule has one finished execution, and answers one a rule', () => {
        const rows = [row('s1', 'seed-a'), row('e1', 'r1'), row('e2', 'r2', 'FAILED'), row('e3', 'r3'), row('x', 'r1', 'SUCCEEDED', 'other-item')];
        const { done, finished } = automationSampleDone(rows, { itemId: 'item', ruleIds, seen: new Set() });
        expect(finished).toBe(3);
        expect(done?.map((e) => e.id).sort()).toEqual(['e1', 'e2', 'e3']);
    });

    it('runs before every other write, whose events the worker is still running long after', () => {
        // The writes are run in budgets.json's order; behind them, the sample waits on their queue (CI run 50059713577).
        expect(Object.entries(budgets.scenarios).filter(([, b]) => b.write).map(([id]) => id)[0]).toBe('automation-dispatch');
    });

    it("never counts an earlier sample's executions", () => {
        const rows = [row('e1', 'r1'), row('e2', 'r2'), row('e3', 'r3'), row('e4', 'r1')];
        expect(automationSampleDone(rows, { itemId: 'item', ruleIds, seen: new Set(['e1', 'e2', 'e3']) })).toEqual({ done: null, finished: 1 });
    });
});

describe('the worker paused after automation-dispatch (decision 780)', () => {
    /** BullMQ's queue as the harness uses it, in memory: a paused flag, the running jobs, the waiting ones. */
    function fakeQueue(waiting: string[], active: number[] = []) {
        const jobs = waiting.map((name, i) => ({ id: String(i), name, removed: false }));
        const state = { paused: false, active: [...active], resumed: 0 };
        return {
            state,
            jobs,
            queue: {
                pause: async () => void (state.paused = true),
                resume: async () => void ((state.paused = false), state.resumed++),
                // Each read finds one fewer job running, as the worker finishes them.
                getActiveCount: async () => state.active.shift() ?? 0,
                getJobs: async (_types: string[], start: number, end: number) =>
                    jobs.filter((j) => !j.removed).slice(start, end + 1).map((j) => ({ name: j.name, remove: async () => void (j.removed = true) })),
            },
        };
    }

    it('names the worker\'s queue and its automation jobs', () => {
        expect(JOB_QUEUE_NAME).toBe(QUEUE_NAME);
        const known: JobName[] = ['automation-event-dispatch', 'automation-rule-chain-dispatch'];
        expect([...AUTOMATION_JOB_NAMES]).toEqual(known);
    });

    it('pauses the queue and waits for the jobs already running, so none overlaps the next write', async () => {
        const f = fakeQueue([], [3, 2, 1]);
        let clock = 0;
        const r = await pauseJobQueue(f.queue, { sleep: async (ms) => void (clock += ms), now: () => clock });
        expect(f.state.paused).toBe(true);
        expect(r).toEqual({ settled: true, active: 0 });
        expect(clock).toBe(150);
    });

    it('stops waiting after its bound and says how many still run', async () => {
        const f = fakeQueue([], Array.from({ length: 1000 }, () => 1));
        let clock = 0;
        const r = await pauseJobQueue(f.queue, { sleep: async (ms) => void (clock += ms), now: () => clock, waitMs: 200 });
        expect(r).toEqual({ settled: false, active: 1 });
        expect(f.state.paused).toBe(true);
    });

    it('releases the queue: the automation jobs the paused writes queued are removed, every other job stays, and it resumes', async () => {
        const names = [...Array.from({ length: 2500 }, (_, i) => (i % 5 === 0 ? 'notification-outbox-flush' : 'automation-event-dispatch')), 'automation-rule-chain-dispatch', 'file-check'];
        const f = fakeQueue(names);
        f.state.paused = true;
        const { removed } = await releaseJobQueue(f.queue, { pageSize: 300 });
        expect(removed).toBe(2001);
        expect(f.jobs.filter((j) => !j.removed).map((j) => j.name).sort()).toEqual([...Array.from({ length: 500 }, () => 'notification-outbox-flush'), 'file-check'].sort());
        expect(f.state).toMatchObject({ paused: false, resumed: 1 });
    });

    it('pauses only after automation-dispatch, and releases before and after the writes', () => {
        const body = functionBodyOf(runSource, 'runScenarios');
        expect(body).toContain("if (id === 'automation-dispatch' && jobs) await jobs.pause();");
        const api = functionBodyOf(runSource, 'runApi');
        expect(api.indexOf('await jobs.release()')).toBeLessThan(api.indexOf('runScenarios('));
        expect(api.lastIndexOf('await jobs.release()')).toBeGreaterThan(api.indexOf('runScenarios('));
    });
});

describe('budgets with the tolerance and one re-run', () => {
    const s = scenario({ p50: 40, p95: 100 });

    it('judges each figure against its budget widened by the tolerance', () => {
        expect(judge(summaryOf(40, 100), s, '10k', 0.25)).toMatchObject({ missed: false, blocking: true });
        const within = judge(summaryOf(49, 124), s, '10k', 0.25);
        expect(within.missed).toBe(false);
        expect(within.checks.every((c) => !c.withinBudget)).toBe(true);
        const missed = judge(summaryOf(40, 126), s, '10k', 0.25);
        expect(missed.checks.filter((c) => !c.within).map((c) => [c.metric, c.limit])).toEqual([['p95', 125]]);
        expect(judge(summaryOf(40, 101), s, '10k', 0).missed).toBe(true);
    });

    it('fails an enforced run only when every attempt missed', () => {
        const miss = attempt({ verdict: judge(summaryOf(40, 200), s, '100k', 0.25) });
        const pass = attempt({ verdict: judge(summaryOf(40, 90), s, '100k', 0.25) });
        expect(verdictOf({ scenarios: { a: { label: 'a', attempts: [miss, miss] } }, enforce: true })).toMatchObject({ failed: true, missed: [{ id: 'a' }] });
        expect(verdictOf({ scenarios: { a: { label: 'a', attempts: [miss, pass] } }, enforce: true }).failed).toBe(false);
        // Reported only, never red, without --enforce (pull requests).
        expect(verdictOf({ scenarios: { a: { label: 'a', attempts: [miss] } }, enforce: false })).toMatchObject({ failed: false, missed: [{ id: 'a' }] });
    });

    it('reports a later gate\'s budget without failing the run', () => {
        const later = scenario({ p95: 100 }, { enforced: false, reportedBecause: 'H3' });
        const miss = attempt({ verdict: judge(summaryOf(40, 500), later, '100k', 0.25) });
        expect(verdictOf({ scenarios: { t: { label: 't', attempts: [miss] } }, enforce: true })).toMatchObject({ failed: false, reported: [{ id: 't' }] });
    });
});

describe('an answer size budget (decision 420)', () => {
    const s = scenario({ p50: 40, p95: 100 }, { answerKB: { raw: 1536, gzip: 400, why: 'the size budget, for this test' } });

    it('judges the raw and gzipped answer in KB, with no tolerance', () => {
        const within = judge(summaryOf(40, 90), s, '10k', 0.25, { bytes: 984 * 1024, gzipBytes: 361 * 1024 });
        expect(within.missed).toBe(false);
        expect(within.checks.filter((c) => c.metric.startsWith('answerKB.')).map((c) => [c.metric, c.measured, c.limit])).toEqual([
            ['answerKB.raw', 984, 1536],
            ['answerKB.gzip', 361, 400],
        ]);
        // 401 KB gzipped is a miss though 25 % would admit it: a size does not vary between samples.
        const over = judge(summaryOf(40, 90), s, '10k', 0.25, { bytes: 984 * 1024, gzipBytes: 401 * 1024 });
        expect(over.checks.filter((c) => !c.within).map((c) => c.metric)).toEqual(['answerKB.gzip']);
        expect(verdictOf({ scenarios: { t: { label: 't', attempts: [attempt({ verdict: over }), attempt({ verdict: over })] } }, enforce: true })).toMatchObject({ failed: true, missed: [{ id: 't' }] });
    });

    it('misses a size it could not measure, and judges none without a budget', () => {
        expect(judge(summaryOf(40, 90), s, '10k', 0.25).checks.filter((c) => !c.within).map((c) => c.metric)).toEqual(['answerKB.raw', 'answerKB.gzip']);
        expect(judge(summaryOf(40, 90), scenario({ p95: 100 }), '10k', 0.25, { bytes: 1e9, gzipBytes: 1e9 }).checks.map((c) => c.metric)).toEqual(['p95']);
    });

    it('refuses the timeline run that measured no size, and gzips an answer the server sent uncompressed', () => {
        const body = functionBodyOf(runSource, 'runScenarios');
        expect(body).toMatch(/if \(scenario\.answerKB && !size\) m\.problems = /);
        expect(body).toMatch(/judge\(m\.summary, scenario, shape, budgets\.tolerance, size\)/);
        expect(runSource).toMatch(/gzipBytes: r\.gzipped \? r\.raw\.length : gzipSync\(plain\)\.length/);
    });

    it('shows each size beside its budget in the report', () => {
        const verdict = judge(summaryOf(40, 90), s, '10k', 0.25, { bytes: 984 * 1024, gzipBytes: 401 * 1024 });
        const md = renderMarkdown({ shape: '10k', enforce: true, baseUrl: 'x', signedInAs: 'y', startedAt: 'z', tolerance: 0.25, scenarios: { t: { label: 'Timeline', attempts: [attempt({ verdict })] } }, verdict: verdictOf({ scenarios: { t: { label: 't', attempts: [attempt({ verdict })] } }, enforce: true }) });
        expect(md).toContain('(answer 984 KB of 1536, gzipped 401 KB of 400, **over**)');
    });
});

describe('known findings (the twin of the plan checks\' knownFinding)', () => {
    const finding = { id: 'F9', shapes: ['100k'], why: 'a reported miss that is not yet fixed, for this test' };
    const s = scenario({ p50: 40, p95: 100 }, { knownFinding: finding });

    it('reports a known miss at its shape without failing the run, and is ordinary elsewhere', () => {
        expect(knownFindingAt(s, '100k')).toBe(finding);
        expect(knownFindingAt(s, '10k')).toBeNull();
        const miss = attempt({ verdict: judge(summaryOf(400, 900), s, '100k', 0.25) });
        expect(verdictOf({ scenarios: { q: { label: 'q', knownFinding: finding, attempts: [miss] } }, enforce: true })).toMatchObject({ failed: false, reported: [{ id: 'q', finding: 'F9' }] });
        const missAt10k = attempt({ verdict: judge(summaryOf(400, 900), s, '10k', 0.25) });
        expect(verdictOf({ scenarios: { q: { label: 'q', attempts: [missAt10k, missAt10k] } }, enforce: true }).failed).toBe(true);
    });

    it('fails the enforced run the day the finding no longer reproduces, until its marker is removed', () => {
        const fixed = attempt({ verdict: judge(summaryOf(30, 90), s, '100k', 0.25) });
        expect(verdictOf({ scenarios: { q: { label: 'q', knownFinding: finding, attempts: [fixed] } }, enforce: true })).toMatchObject({ failed: true, staleFindings: [{ id: 'q', finding: 'F9' }] });
    });

    it('says what it is', () => {
        expect(budgetProblems({ ...budgets, scenarios: { a: scenario({ p95: 10 }, { knownFinding: { id: 'F9', shapes: ['1m'], why: 'x' } }) } })).toContain('a: a known finding names its id, its shapes and why');
    });
});

describe('the ratio rules', () => {
    const rule = [{ scenario: 'detail', metric: 'p95' as const, max: 1.2 }];

    it('judges the 100k figure against the 10k one, with the tolerance', () => {
        expect(judgeRatios({ detail: { summary: summaryOf(20, 30) } }, { detail: { summary: summaryOf(20, 25) } }, rule, 0.25)[0]).toMatchObject({ judged: true, ratio: 1.2, limit: 1.5, within: true });
        expect(judgeRatios({ detail: { summary: summaryOf(20, 40) } }, { detail: { summary: summaryOf(20, 25) } }, rule, 0.25)[0]).toMatchObject({ judged: true, ratio: 1.6, within: false });
    });

    it('never passes a rule it could not judge', () => {
        const [r] = judgeRatios({ detail: { summary: summaryOf(20, 30) } }, {}, rule, 0.25);
        expect(r).toMatchObject({ judged: false, within: false });
        expect(verdictOf({ scenarios: {}, ratios: [r!], enforce: true }).failed).toBe(true);
        expect(verdictOf({ scenarios: {}, ratios: [r!], enforce: false }).failed).toBe(false);
    });
});

describe("the timeline scenario's answer check (decisions 418 and 419)", () => {
    const row = (id: string, context: boolean): TimelineData['rows'][number] => ({
        id,
        key: `AA-${id.slice(1)}`,
        title: id,
        projectId: 'p',
        teamId: 't',
        typeId: 'ty',
        stateCategory: 'UNSTARTED',
        assigneeId: null,
        parentId: null,
        sortKey: id,
        startDate: '2026-03-02',
        dueDate: '2026-03-04',
        actualStart: null,
        actualFinish: null,
        milestoneId: null,
        calendarId: 'c',
        version: 1,
        context,
    });
    const data: TimelineData = {
        asOf: '2026-03-02',
        rows: [row('w1', false), row('w2', false), row('w3', true)],
        edges: [{ id: 'e1', fromId: 'w1', toId: 'w3' }],
        calendars: [{ id: 'c', teamId: null, timeZone: 'Europe/Sofia', workingWeekdays: [1, 2, 3, 4, 5], holidays: [] }],
        milestones: [],
        projects: [{ id: 'p', name: 'P', keyPrefix: 'AA', dueDate: null, archived: false }],
        hiddenDependencies: 0,
        omittedContextRows: 0,
    };
    const wire = () => JSON.parse(JSON.stringify(encodeTimeline(data))) as Record<string, unknown>;

    it("names the route's own format", () => {
        expect(HARNESS_WIRE_FORMAT).toBe(TIMELINE_WIRE_FORMAT);
    });

    it('counts the rows, the context rows and the relations of the compact answer', () => {
        expect(timelineAnswerCounts(wire())).toEqual({ problem: null, rows: 2, contextRows: 1, edges: 1 });
    });

    it('refuses the plain answer, an engine result, and rows that are not their declared columns', () => {
        expect(timelineAnswerCounts(JSON.parse(JSON.stringify(data))).problem).toMatch(/decision 419/);
        expect(timelineAnswerCounts({ ...wire(), schedule: { ok: true } }).problem).toMatch(/engine result/);
        const short = wire();
        short.rows = (short.rows as unknown[][]).map((r) => r.slice(1));
        expect(timelineAnswerCounts(short).problem).toMatch(/declared columns/);
        expect(timelineAnswerCounts(null).problem).toMatch(/nothing/);
    });
});

describe('the report', () => {
    it('puts every figure beside its budget and says why a run is red', () => {
        const s = scenario({ p50: 40, p95: 100 });
        const scenarios = {
            good: { label: 'Good', attempts: [attempt({ summary: summaryOf(30, 80), verdict: judge(summaryOf(30, 80), s, '10k', 0.25) })] },
            empty: { label: 'Empty', attempts: [attempt({ ok: 0, statuses: { 401: 200 }, summary: summarise([]) })] },
        };
        const verdict = verdictOf({ scenarios, enforce: false });
        const md = renderMarkdown({ shape: '10k', enforce: false, baseUrl: 'http://x', signedInAs: 'm', startedAt: 't', tolerance: 0.25, scenarios, ratios: [], verdict });
        expect(md).toContain('| Good | 200 | 30 | 40 | 80 | 100 | within budget |');
        expect(md).toContain('**refused**: 0 of 200 samples succeeded (statuses: 401×200); nothing was measured');
        expect(md).toContain('**Result: red.**');
    });
});
