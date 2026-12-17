#!/usr/bin/env node
/**
 * The latency harness (Hardening H2b; docs/porting/maps/H2.md parts 1.4 to
 * 1.7; docs/performance.md, "Latency"; owner decisions 166 to 169).
 *
 *   node scripts/perf/run.mjs [--base-url URL] [--shape 10k|100k] [--enforce]
 *       [--compare perf-summary-10k.json] [--browser] [--out DIR]
 *       [--only a,b] [--samples N] [--warmup N] [--concurrency-clients N]
 *
 * Against the BUILT app (`npm run start`, the standalone server) and the
 * seeded database (`scripts/seed-scale/`), it signs in through the
 * credentials flow as the seed's heavy member, finds the scenarios' targets
 * through the API, then for each scenario in `budgets.json` warms it and
 * takes its samples one after another (p50 and p95 of the time from the
 * request to the last byte of its response, as the browser waits for it),
 * runs a concurrent pass (reported, never budgeted) and, with `--browser`,
 * the browser timings through Playwright's Chromium (reported only).
 *
 * It writes `perf-summary.json` and `perf-summary.md` to `--out` (and the
 * Markdown to `$GITHUB_STEP_SUMMARY` when set) and exits:
 *   0  every scenario measured (and, with --enforce, within its budget);
 *   1  a scenario measured nothing (always), or a budget or ratio rule was
 *      missed on both attempts (with --enforce: the nightly 100k run);
 *   2  a usage error or an unusable environment (no sign-in, bad budgets).
 *
 * Decision 168: budgets block only the nightly 100k run, with 25 %
 * tolerance and one automatic re-run of a failing scenario; a run that
 * measured nothing blocks everywhere. Written fresh for Islestone; plain
 * Node, `undici` (already a dependency) and `perf_hooks`, no new tool
 * (decision 169).
 *
 * `canvas-open` (4.2b; docs/porting/maps/4.2.md, "Performance") also reaches
 * the collaboration server, at `--collab-url` (`PERF_COLLAB_URL`, else the
 * app's port plus one, where `serve.sh` starts it), through Hocuspocus's own
 * provider over `ws` (both already dependencies) on one socket for the run,
 * as a browser tab holds one (decision 434).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';

import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { Agent, request } from 'undici';
import WS from 'ws';
import * as Y from 'yjs';

import { automationSampleDone, budgetProblems, JOB_QUEUE_NAME, judge, judgeRatios, knownFindingAt, pauseJobQueue, releaseJobQueue, renderMarkdown, summarise, takeSamples, timelineAnswerCounts, verdictOf } from './lib.mjs';

/**
 * The seed's password for every account it makes (the owner and each
 * member): `SEED_PASSWORD` in scripts/seed-scale/workspace.ts, held
 * equal by tests/unit/perf/harness.test.ts. A throwaway value on a
 * throwaway database.
 */
export const SEED_PASSWORD = 'seed-scale-perf-2026'; // pragma: allowlist secret — the seed's disposable account
const OPEN_CATEGORIES = 'BACKLOG,UNSTARTED,STARTED';
const TIMELINE_ITEM_LIMIT = 5000;
const SEARCH_QUERY = 'задачата проекта'; // the plan checks' and the statement counts' query (tests/perf)
const FILE_SEARCH_QUERY = 'отчет'; // a word of the seed's file names, the file-name plan check's and statement count's query (4.4b)

function usage(message) {
    process.stderr.write(`perf: ${message}\n`);
    process.exit(2);
}

const { values: args } = parseArgs({
    options: {
        'base-url': { type: 'string', default: process.env.PERF_BASE_URL || 'http://127.0.0.1:3100' },
        shape: { type: 'string', default: process.env.PERF_SHAPE || '10k' },
        email: { type: 'string' },
        budgets: { type: 'string', default: path.join(path.dirname(new URL(import.meta.url).pathname), 'budgets.json') },
        out: { type: 'string', default: process.env.PERF_REPORT_DIR || 'perf-report' },
        enforce: { type: 'boolean', default: false },
        compare: { type: 'string' },
        browser: { type: 'boolean', default: false },
        only: { type: 'string' },
        samples: { type: 'string' },
        warmup: { type: 'string' },
        'concurrency-clients': { type: 'string', default: '10' },
        'skip-api': { type: 'boolean', default: false },
        'browser-runs': { type: 'string' },
        'collab-url': { type: 'string', default: process.env.PERF_COLLAB_URL },
    },
    strict: true,
});

const base = args['base-url'].replace(/\/$/, '');
const shape = args.shape;
if (!['10k', '100k'].includes(shape)) usage(`--shape must be 10k or 100k (got ${shape})`);
const budgets = JSON.parse(fs.readFileSync(args.budgets, 'utf8'));
const problems = budgetProblems(budgets);
if (problems.length) usage(`budgets.json: ${problems.join('; ')}`);
const intArg = (name) => {
    if (args[name] === undefined) return undefined;
    const n = Number(args[name]);
    if (!Number.isInteger(n) || n < 0) usage(`--${name} must be a whole number`);
    return n;
};
const samplesOverride = intArg('samples');
const warmupOverride = intArg('warmup');
const clients = intArg('concurrency-clients') ?? 10;
const only = args.only ? new Set(args.only.split(',')) : null;
if (only) for (const id of only) if (!budgets.scenarios[id]) usage(`--only names an unknown scenario: ${id}`);
const slug = `perf-${shape}`;
const email = args.email || `member003@${slug}.seed.invalid`;
const password = process.env.PERF_PASSWORD || SEED_PASSWORD;

// ── HTTP ───────────────────────────────────────────────────────────────
const agent = new Agent({ keepAliveTimeout: 60_000, connections: 32 });
let cookie = '';

/** One request, timed from its start to the last byte of its body (gzip accepted, as a browser does). */
async function call(method, urlPath, { body, headers = {}, dispatcher = agent } = {}) {
    const started = performance.now();
    const res = await request(`${base}${urlPath}`, {
        method,
        dispatcher,
        headers: {
            cookie,
            'accept-encoding': 'gzip',
            accept: 'application/json, text/html',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = Buffer.from(await res.body.arrayBuffer());
    const ms = performance.now() - started;
    const gzipped = res.headers['content-encoding'] === 'gzip';
    return { status: res.statusCode, ms, raw, gzipped, headers: res.headers };
}

function bodyOf(r) {
    const text = (r.gzipped ? gunzipSync(r.raw) : r.raw).toString('utf8');
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

/**
 * The sibling workspace, whose first project (`AA`) is the 5,000-item timeline project the timeline scenarios
 * read (Hardening H3, `scripts/seed-scale/timeline.ts`); the seed invites the heavy member to it.
 */
const timelineSlug = `perf-${shape}-sibling`;
const TIMELINE_PROJECT_PREFIX = 'AA';
const api = (p, at = slug) => `/api/t/${at}${p}`;

// ── The canvas (4.2b's `canvas-open`) ──────────────────────────────────
/** The collaboration server's public port: `--collab-url`, else the app's port plus one (`serve.sh`). */
const collabUrl = (() => {
    if (args['collab-url']) return args['collab-url'];
    const u = new URL(base);
    return `ws://${u.hostname}:${Number(u.port || 80) + 1}`;
})();
const CANVAS_TITLE = 'Perf harness canvas';
/** The map's canvas: 200 shapes (docs/porting/maps/4.2.md, "Performance"). */
const CANVAS_SHAPES = 200;
/** The canvas document's records map (`CANVAS_RECORDS_MAP` in src/lib/canvas/schema.ts). */
const CANVAS_RECORDS = 'records';
const INDEX_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** Shape `i` (1-based): a labelled rectangle on a 20-column grid, valid under tldraw 3.15.6 and the canvas schema. */
function harnessShape(i) {
    const text = `Card ${i}`;
    return {
        id: `shape:perf${String(i).padStart(3, '0')}`,
        typeName: 'shape',
        type: 'geo',
        x: (i % 20) * 140,
        y: Math.floor(i / 20) * 120,
        rotation: 0,
        index: `b${INDEX_DIGITS[Math.floor(i / 62)]}${INDEX_DIGITS[i % 62]}`,
        parentId: 'page:page',
        isLocked: false,
        opacity: 1,
        meta: {},
        props: {
            geo: 'rectangle', dash: 'draw', url: '', w: 120, h: 90, growY: 0, scale: 1, labelColor: 'black', color: 'black', fill: 'none', size: 'm',
            font: 'draw', align: 'middle', verticalAlign: 'middle', richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
        },
    };
}
let canvasSocket = null;
/** The run's one socket to the collaboration server, sending the app's origin as a browser does. */
function collabSocket() {
    if (!canvasSocket) {
        const origin = new URL(base).origin;
        const Socket = class extends WS {
            constructor(url, protocols) {
                super(url, protocols, { headers: { origin } });
            }
        };
        canvasSocket = new HocuspocusProviderWebsocket({ url: collabUrl, WebSocketPolyfill: Socket });
    }
    return canvasSocket;
}
/** Attach a document on the run's socket until its first sync: the provider, or null (refused, or 10 s). */
function attachDocument(documentName, token, doc) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (!value) provider.destroy();
            resolve(value);
        };
        const provider = new HocuspocusProvider({
            websocketProvider: collabSocket(),
            name: documentName,
            document: doc,
            token,
            onSynced: () => done(provider),
            onAuthenticationFailed: () => done(null),
        });
        const timer = setTimeout(() => done(null), 10_000);
        provider.attach();
    });
}
const shapeCount = (doc) => [...doc.getMap(CANVAS_RECORDS).values()].filter((r) => r && r.typeName === 'shape').length;

/** The heavy member's own canvas of 200 shapes in the workspace's tree, made once and kept. */
async function harnessCanvas() {
    const found = await getJson(`/pages/search?q=${encodeURIComponent(CANVAS_TITLE)}&scope=workspace`);
    let id = found.pages.find((p) => p.title === CANVAS_TITLE)?.id;
    if (!id) {
        const made = await call('POST', api('/pages'), { body: { projectId: null, title: CANVAS_TITLE, kind: 'CANVAS' } });
        if (made.status !== 201) usage(`could not make the harness's canvas: ${made.status}`);
        id = bodyOf(made).id;
    }
    const minted = await call('POST', api(`/pages/${id}/collaboration-token`));
    if (minted.status !== 200 || bodyOf(minted).access !== 'write') usage(`could not open the harness's canvas for writing: ${minted.status}`);
    const doc = new Y.Doc();
    const provider = await attachDocument(bodyOf(minted).documentName, bodyOf(minted).token, doc);
    if (!provider) usage(`the collaboration server at ${collabUrl} did not sync the harness's canvas (is it running? serve.sh starts it)`);
    if (shapeCount(doc) < CANVAS_SHAPES) {
        const records = doc.getMap(CANVAS_RECORDS);
        doc.transact(() => {
            if (!records.has('document:document')) records.set('document:document', { id: 'document:document', typeName: 'document', gridSize: 10, name: '', meta: {} });
            if (!records.has('page:page')) records.set('page:page', { id: 'page:page', typeName: 'page', name: 'Page 1', index: 'a1', meta: {} });
            for (let i = 1; i <= CANVAS_SHAPES; i++) {
                const shape = harnessShape(i);
                if (!records.has(shape.id)) records.set(shape.id, shape);
            }
        });
        const until = Date.now() + 15_000;
        while (provider.unsyncedChanges > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
        if (provider.unsyncedChanges > 0) usage("the collaboration server did not take the harness's canvas");
    }
    // Leaving unloads the document, and the server stores it as it unloads.
    provider.destroy();
    return { id };
}

/**
 * The heavy member's own empty canvas for "Create work items" (4.2c's
 * `canvas-create-items-10`), made once and kept. The route changes no canvas
 * content (the person's editor converts the shapes), so no collaboration
 * server is needed and no shape exists: each run names ten shape ids of its
 * own.
 */
const ITEMS_CANVAS_TITLE = 'Perf harness items canvas';
/**
 * Its items go to a project of their own, made once per run, so the 550 a run
 * adds (50 samples and 5 warm-ups of ten) never sit in a project the reads or
 * the plan checks read, and a run never meets the 1,275 appends a project's
 * last sort key takes before the nightly rebalance must run. They are made as
 * the workspace's owner, never the heavy member, so My Work's "created by me"
 * and its plan keep the seed's counts, and deleted when the pass ends
 * (`removeItems`), so the plan checks run after the harness read the seed's
 * newest live items, not these.
 */
const ITEMS_CANVAS_PROJECT_PREFIX = `PH${Date.now().toString(36).toUpperCase().slice(-8)}`;
async function harnessItemsCanvas(teamId) {
    const owner = await signInAs(`owner@${slug}.seed.invalid`);
    const found = await getJson(`/pages/search?q=${encodeURIComponent(ITEMS_CANVAS_TITLE)}&scope=workspace`);
    let id = found.pages.find((p) => p.title === ITEMS_CANVAS_TITLE)?.id;
    if (!id) {
        const made = await call('POST', api('/pages'), { body: { projectId: null, title: ITEMS_CANVAS_TITLE, kind: 'CANVAS' } });
        if (made.status !== 201) usage(`could not make the harness's items canvas: ${made.status}`);
        id = bodyOf(made).id;
    }
    const made = await call('POST', api('/projects'), { body: { teamId, name: `Perf harness canvas items ${ITEMS_CANVAS_PROJECT_PREFIX}`, keyPrefix: ITEMS_CANVAS_PROJECT_PREFIX } });
    if (made.status !== 201) usage(`could not make the harness's canvas items project: ${made.status}`);
    const madeIds = [];
    return {
        id,
        projectId: bodyOf(made).id,
        cookie: owner.cookie,
        /** The items a sample made, kept for `removeItems`. */
        made: madeIds,
        /** Delete what the scenario made, as the owner, a hundred at a time (`BULK_MAX`). */
        removeItems: async () => {
            for (let i = 0; i < madeIds.length; i += 100) {
                const r = await call('POST', api('/work-items/bulk/delete'), { body: { workItemIds: madeIds.slice(i, i + 100) }, headers: { cookie: owner.cookie } });
                if (!isOk(r.status)) process.stderr.write(`perf: could not delete the canvas scenario's items: ${r.status}\n`);
            }
            madeIds.length = 0;
        },
    };
}

/**
 * The automation scenario's rules (5.1d, `automation-dispatch`): a project of its own with one item, and ten On
 * rules of that project on the item's update, each a Notify to the item's creator, made as the workspace's owner
 * when the run measures it and archived, with the item deleted, when the write pass ends. Nothing else in the
 * harness writes in the project, so no other scenario runs these rules. The executions run in the worker
 * (`serve.sh` starts it beside the app).
 */
const AUTOMATION_PROJECT_PREFIX = `PA${Date.now().toString(36).toUpperCase().slice(-8)}`;
const AUTOMATION_RULES = 10;
async function harnessAutomations(teamId, typeId) {
    const owner = await signInAs(`owner@${slug}.seed.invalid`);
    const as = { cookie: owner.cookie };
    const project = await call('POST', api('/projects'), { body: { teamId, name: `Perf harness automations ${AUTOMATION_PROJECT_PREFIX}`, keyPrefix: AUTOMATION_PROJECT_PREFIX }, headers: as });
    if (project.status !== 201) usage(`could not make the harness's automation project: ${project.status}`);
    const projectId = bodyOf(project).id;
    const made = await call('POST', api('/work-items'), { body: { projectId, typeId, title: 'Perf harness automation item' }, headers: as });
    if (made.status !== 201) usage(`could not make the harness's automation item: ${made.status}`);
    const rules = [];
    for (let i = 0; i < AUTOMATION_RULES; i++) {
        const r = await call('POST', api('/automation-rules'), {
            body: { name: `Perf harness rule ${i + 1}`, projectId, triggerEvent: 'WORK_ITEM_UPDATED', actionType: 'NOTIFY', actionConfig: { words: 'Perf harness: {key}', roles: ['CREATOR'] }, status: 'ENABLED' },
            headers: as,
        });
        if (r.status !== 201) usage(`could not make the harness's automation rule: ${r.status} ${JSON.stringify(bodyOf(r)).slice(0, 200)}`);
        rules.push(bodyOf(r));
    }
    return {
        cookie: owner.cookie,
        item: { id: bodyOf(made).id, version: bodyOf(made).version },
        /** The scenario's own rules: a sample waits for one finished execution of each (`automationSampleDone`). */
        ruleIds: rules.map((r) => r.id),
        /** Executions already counted, so a sample counts only its own. */
        seen: new Set(),
        remove: async () => {
            for (const rule of rules) {
                const r = await call('DELETE', api(`/automation-rules/${rule.id}`), { headers: { ...as, 'if-match': `"${rule.version}"` } });
                if (!isOk(r.status)) process.stderr.write(`perf: could not archive the automation scenario's rule: ${r.status}\n`);
            }
            const gone = await call('DELETE', api(`/work-items/${bodyOf(made).id}`), { headers: as });
            if (!isOk(gone.status)) process.stderr.write(`perf: could not delete the automation scenario's item: ${gone.status}\n`);
        },
    };
}

async function getJson(p, at = slug) {
    const r = await call('GET', api(p, at));
    if (r.status !== 200) throw new Error(`GET ${p}: ${r.status} ${String(bodyOf(r)).slice(0, 200)}`);
    return bodyOf(r);
}

function setCookies(headers, jar) {
    const raw = headers['set-cookie'];
    for (const c of Array.isArray(raw) ? raw : raw ? [raw] : []) {
        const [pair] = c.split(';');
        const eq = pair.indexOf('=');
        jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1));
    }
}

/** The credentials flow NextAuth serves, as the sign-in page posts it: a session's cookies and the session. */
async function signInAs(address) {
    const jar = new Map();
    const csrf = await request(`${base}/api/auth/csrf`, { dispatcher: agent });
    setCookies(csrf.headers, jar);
    const { csrfToken } = await csrf.body.json();
    const form = new URLSearchParams({ csrfToken, email: address, password, json: 'true', callbackUrl: `${base}/` });
    const res = await request(`${base}/api/auth/callback/credentials`, {
        method: 'POST',
        dispatcher: agent,
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
        body: form.toString(),
    });
    setCookies(res.headers, jar);
    await res.body.dump();
    const jarCookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const session = await (await request(`${base}/api/auth/session`, { dispatcher: agent, headers: { cookie: jarCookie } })).body.json();
    if (session?.user?.email !== address) usage(`could not sign in as ${address} at ${base} (is the seeded database behind it, and the server's DATA_ENCRYPTION_KEY the seed's?)`);
    if (!session.user.memberships?.some((m) => m.slug === slug)) usage(`${address} is not a member of ${slug}`);
    return { cookie: jarCookie, session, jar };
}

/** The heavy member's session, every scenario's caller. */
async function signIn() {
    const { cookie: c, session, jar } = await signInAs(email);
    cookie = c;
    if (!session.user.memberships?.some((m) => m.slug === timelineSlug)) usage(`${email} is not a member of ${timelineSlug} (seed the shape again: since H3 the sibling holds the timeline project)`);
    return { userId: session.user.id, jar };
}

// ── Change-notice streams (4.3a; docs/live-updates.md) ─────────────────
/** Streams hold a connection each: their own pool, so the scenarios' requests never wait behind one. */
const streamAgent = new Agent({ keepAliveTimeout: 1_000, connections: 1_024 });

/** One server-sent event block (`event:`, `data:`; comments and `retry:` skipped), or null. */
function parseSseBlock(block) {
    let event = null;
    const data = [];
    for (const line of block.split('\n')) {
        if (line.startsWith(':') || line === '') continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
    }
    if (event === null && data.length === 0) return null;
    return { event: event ?? 'message', data: data.join('\n') };
}

/**
 * Open `GET /change-notices` with a session's cookie. Answers its status and,
 * when 200, `waitFor(predicate, timeoutMs)` (the next event the predicate
 * accepts, or null at the timeout or the stream's end) and `close()`.
 */
async function openNoticeStream(sessionCookie) {
    const res = await request(`${base}${api('/change-notices')}`, { method: 'GET', dispatcher: streamAgent, headers: { cookie: sessionCookie, accept: 'text/event-stream' } });
    if (res.statusCode !== 200) {
        // The refusal's reason (a cap's name, never an id) goes into the scenario's problem.
        const reason = (await res.body.text().catch(() => '')).match(/"cap":"([a-z]+)"/)?.[1];
        return { status: res.statusCode, reason: reason ? `cap ${reason}` : null };
    }
    const waiters = new Set();
    let ended = false;
    // `ready` is the stream's first event: kept, so a caller that opens many
    // streams before it waits never misses one that already arrived.
    let markReady;
    const ready = new Promise((resolve) => (markReady = resolve));
    const decoder = new TextDecoder();
    let buffer = '';
    const done = (async () => {
        try {
            for await (const chunk of res.body) {
                buffer += decoder.decode(chunk, { stream: true });
                let cut;
                while ((cut = buffer.indexOf('\n\n')) >= 0) {
                    const ev = parseSseBlock(buffer.slice(0, cut));
                    buffer = buffer.slice(cut + 2);
                    if (!ev) continue;
                    if (ev.event === 'ready') markReady(true);
                    for (const w of [...waiters]) {
                        if (w.accepts(ev)) {
                            waiters.delete(w);
                            w.resolve(ev);
                        }
                    }
                }
            }
        } catch {
            // Closed by us, or by the server: the waiters are answered below.
        } finally {
            ended = true;
            markReady(false);
            for (const w of waiters) w.resolve(null);
            waiters.clear();
        }
    })();
    return {
        status: 200,
        /** True once the stream's `ready` arrived (within `timeoutMs`), false when it ended or timed out first. */
        ready: (timeoutMs = 10_000) => Promise.race([ready, new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs).unref())]),
        waitFor(accepts, timeoutMs = 10_000) {
            if (ended) return Promise.resolve(null);
            return new Promise((resolve) => {
                const w = { accepts, resolve: (ev) => (clearTimeout(timer), resolve(ev)) };
                const timer = setTimeout(() => {
                    waiters.delete(w);
                    resolve(null);
                }, timeoutMs);
                waiters.add(w);
            });
        },
        async close() {
            res.body.destroy();
            await done;
        },
    };
}

/** A notice for the item at a version after `after`. */
const noticeFor = (id, after) => (ev) => {
    if (ev.event !== 'notice') return false;
    try {
        const n = JSON.parse(ev.data);
        return n.kind === 'workItem' && n.id === id && typeof n.version === 'number' && n.version > after;
    } catch {
        return false;
    }
};

/** How many accounts `notice-fanout` signs in, ten streams each (the per-person cap, decision 437): 300 streams. */
const FANOUT_ACCOUNTS = 30;
const FANOUT_STREAMS_PER_ACCOUNT = 10;

/**
 * The fan-out's accounts: the owner and the first members but the heavy member, whose own sessions
 * (the scenarios' caller, `notice-delivery`'s watching stream) already count against the per-person cap.
 */
const fanoutAddresses = () =>
    [`owner@${slug}.seed.invalid`, ...Array.from({ length: FANOUT_ACCOUNTS }, (_, i) => `member${String(i + 1).padStart(3, '0')}@${slug}.seed.invalid`)]
        .filter((a) => a !== email)
        .slice(0, FANOUT_ACCOUNTS);

/** Each board column's first card in the project (the board reads one list per state, in manual order). */
async function firstCards(project, states) {
    return Promise.all(
        states.map(async (s) => ({ state: s, first: (await getJson(`/work-items?projectId=${project.id}&stateId=${s.id}&order=manual&limit=1`)).items[0] })),
    );
}

const DAY_MS = 86_400_000;
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
/** The export's limits (`TIME_TOTALS_LIMITS` in src/lib/time/totals.ts; tests/unit/perf/harness.test.ts holds them equal). */
const TIME_EXPORT_RANGE_DAYS = 366;
const TIME_EXPORT_ROWS_MAX = 50_000;

/**
 * The time export's window (decision 559): the longest one ending with the Sunday of `timeWeek` that the export
 * answers, at most TIME_EXPORT_RANGE_DAYS days and TIME_EXPORT_ROWS_MAX entries, found from Time totals by week
 * (the same filter and the same entries the export reads). Whole weeks are taken from the newest back while they
 * fit; at 10k that is the whole range, at 100k about a month.
 */
async function timeExportWindow(timeWeek) {
    const end = Date.parse(`${timeWeek}T00:00:00Z`) + 6 * DAY_MS;
    const earliest = dayOf(end - (TIME_EXPORT_RANGE_DAYS - 1) * DAY_MS);
    const to = dayOf(end);
    const totals = await getJson(`/time-totals?from=${earliest}&to=${to}&groupBy=week`);
    const weeks = (totals.groups ?? []).map((g) => ({ weekStart: g.subject.weekStart, entries: g.entries })).sort((a, b) => (a.weekStart < b.weekStart ? 1 : -1));
    let from = null;
    let entries = 0;
    for (const w of weeks) {
        if (entries + w.entries > TIME_EXPORT_ROWS_MAX) break;
        entries += w.entries;
        from = w.weekStart < earliest ? earliest : w.weekStart;
    }
    if (from !== null && entries === totals.total?.entries) from = earliest;
    if (from === null || entries === 0) usage(`the time export has no window ending ${to} with entries under ${TIME_EXPORT_ROWS_MAX}`);
    return { from, to, entries, days: Math.round((end - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1 };
}
/** The Monday of the week holding `t` (UTC date parts, as the seed's weeks). */
function mondayOf(t) {
    const d = new Date(dayOf(t) + 'T00:00:00Z');
    return dayOf(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY_MS);
}

// ── Discovery: the scenarios' targets, read through the API ────────────
async function discover(userId) {
    const projects = (await getJson('/projects')).filter((p) => !p.archivedAt && !p.deletedAt);
    if (projects.length === 0) usage(`${slug} has no projects`);
    const metrics = await Promise.all(projects.map((p) => getJson(`/work-items/metrics?projectId=${p.id}`)));
    const sized = projects.map((p, i) => ({ ...p, total: metrics[i].total, open: OPEN_CATEGORIES.split(',').reduce((n, c) => n + (metrics[i].byCategory[c] ?? 0), 0) }));
    const project = sized.find((p) => p.keyPrefix === 'AA') ?? sized[0];
    const big = [...sized].sort((a, b) => b.total - a.total || (a.id < b.id ? -1 : 1))[0];
    const statesOf = async (teamId) => (await getJson(`/teams/${teamId}/workflow-states`)).filter((s) => !s.archivedAt);
    const bigStates = await statesOf(big.teamId);
    const todo = bigStates.find((s) => s.name === 'Todo') ?? bigStates.find((s) => s.category === 'UNSTARTED');
    if (!todo) usage(`no Todo state in ${big.keyPrefix}'s team`);
    const fields = await getJson(`/projects/${project.id}/custom-fields`);
    const selectField = fields.find((f) => f.type === 'SELECT' && !f.archivedAt);
    if (!selectField) usage(`${project.keyPrefix} has no select field`);
    // The detail's item: of the project's first page, the one with the most sub-items, then comments (as tests/perf/perf-world.ts picks).
    const firstPage = (await getJson(`/work-items?projectId=${project.id}&order=manual&limit=50`)).items;
    const details = await Promise.all(firstPage.map((r) => getJson(`/work-items/${r.id}`)));
    const item = [...details].sort((a, b) => b.counts.subItems - a.counts.subItems || b.counts.comments - a.counts.comments || (a.id < b.id ? -1 : 1))[0];
    // Attachments (4.4b): of the same first page, the item with the most attachments (one item in ten carries some).
    const attachmentCounts = await Promise.all(firstPage.map(async (r) => ({ id: r.id, n: (await getJson(`/work-items/${r.id}/attachments`)).attachments.length })));
    const attachmentItem = attachmentCounts.sort((a, b) => b.n - a.n || (a.id < b.id ? -1 : 1))[0];
    if (!attachmentItem || !(attachmentItem.n > 0)) usage(`${project.keyPrefix}'s first page holds no item with attachments (a seed from before 4.4b?)`);
    // The writes: open items of the project, never the detail's item.
    const projectStates = await statesOf(project.teamId);
    const backlog = projectStates.find((s) => s.category === 'BACKLOG');
    const unstarted = projectStates.find((s) => s.category === 'UNSTARTED');
    const started = projectStates.find((s) => s.category === 'STARTED');
    const open = (await getJson(`/work-items?projectId=${project.id}&stateCategory=BACKLOG,UNSTARTED&order=manual&limit=100`)).items.filter((r) => r.id !== item.id);
    if (open.length < 60) usage(`${project.keyPrefix} has too few open items for the writes (${open.length})`);
    const types = await getJson('/work-item-types');
    // The timeline (H3; docs/porting/maps/3.1.md, "Performance"): the sibling's timeline project, 5,000 items.
    const tl = (await getJson('/projects', timelineSlug)).find((p) => p.keyPrefix === TIMELINE_PROJECT_PREFIX && !p.archivedAt && !p.deletedAt);
    if (!tl) usage(`${timelineSlug} has no timeline project ${TIMELINE_PROJECT_PREFIX}`);
    const tlTotal = (await getJson(`/work-items/metrics?projectId=${tl.id}`, timelineSlug)).total;
    if (tlTotal > TIMELINE_ITEM_LIMIT) usage(`${timelineSlug}'s project holds ${tlTotal} items, above the timeline's ${TIMELINE_ITEM_LIMIT}`);
    const timeline = { label: `project ${tl.keyPrefix} of ${timelineSlug}`, slug: timelineSlug, query: `projectId=${tl.id}`, count: tlTotal, page: `/t/${timelineSlug}/projects/${tl.keyPrefix}`, viewKey: `project:${tl.id}` };
    const columns = await firstCards(big, bigStates);
    // Time (3.4d's scenarios): last week, the heavy member's full one, and its item with an entry (My time, an item's time).
    const timeWeek = mondayOf(Date.now() - 7 * DAY_MS);
    const week = await getJson(`/time-entries?week=${timeWeek}`);
    const timeItem = week.entries.find((e) => e.item?.kind === 'visible' && e.minutes !== null)?.item;
    if (!timeItem) usage(`the heavy member has no time on a visible item in the week of ${timeWeek}`);
    const timeExport = !only || only.has('time-export') ? await timeExportWindow(timeWeek) : null;
    // Checklist records (4.5b): the heavy member's Started record of the seed's 300-check checklist, and its first check's result.
    const recordRows = (await getJson(`/checklist-records?projectId=${project.id}&status=STARTED`)).records;
    const largeRow = recordRows.find((r) => r.counts?.checks === 300);
    if (!largeRow) usage(`${project.keyPrefix} holds no Started checklist record of 300 checks (a seed from before 4.5b?)`);
    const largeChecklistRecord = await getJson(`/checklist-records/${largeRow.id}`);
    const firstCheck = largeChecklistRecord.sections[0]?.checks[0];
    if (!firstCheck?.result) usage('the 300-check checklist record\'s first check has no result');
    const record = { id: largeRow.id, checkId: firstCheck.id, resultVersion: firstCheck.result.version };
    // Dashboards (3.6d's write scenario): the heavy member's own "Perf harness" dashboard, made once and kept.
    const dashboards = await getJson('/dashboards');
    let dashboard = dashboards.dashboards.find((d) => d.mine && d.name === 'Perf harness');
    if (!dashboard) {
        const made = await call('POST', api('/dashboards'), { body: { name: 'Perf harness', visibility: 'PERSONAL' } });
        if (made.status !== 201) usage(`could not make the harness's dashboard: ${made.status}`);
        dashboard = bodyOf(made);
    }
    // The canvas (4.2b's `canvas-open`), only when the run measures it: it needs the collaboration server.
    const canvas = !only || only.has('canvas-open') ? await harnessCanvas() : null;
    // "Create work items" (4.2c's `canvas-create-items-10`): an empty canvas of its own.
    const itemsCanvas = !only || only.has('canvas-create-items-10') ? await harnessItemsCanvas(project.teamId) : null;
    // Automations (5.1d's `automation-dispatch`): ten rules on one item of a project of its own.
    const automations = !only || only.has('automation-dispatch') ? await harnessAutomations(project.teamId, types[0].id) : null;
    // Files with bytes (4.4c, decision 519): the seed's sampled image and PDF attachments, found by their name.
    const previews = !only || only.has('file-preview') ? await sampledPreviews() : [];
    return { userId, projects: sized, project, big, bigStates, todo, selectField, item, open, backlog, unstarted, started, typeId: types[0].id, timeline, columns, timeWeek, timeItem, timeExport, attachmentItem, dashboard, canvas, itemsCanvas, automations, previews, record };
}

/**
 * The seed's files that hold real bytes (`scripts/seed-scale/attachments.ts`, "Seed sample N.png" and ".pdf"):
 * the palette's file-name search finds their items, each item's attachments name the previewable ones.
 */
async function sampledPreviews() {
    const found = await getJson(`/search/files?q=${encodeURIComponent('Seed sample')}&limit=20`);
    const itemIds = [...new Set((found.hits ?? []).map((h) => h.id))].slice(0, 20);
    const lists = await Promise.all(itemIds.map((id) => getJson(`/work-items/${id}/attachments`)));
    const out = [];
    for (const list of lists) {
        for (const a of list.attachments ?? []) {
            if (!/^Seed sample \d+\.(png|pdf)$/.test(a.fileName) || a.state !== 'available') continue;
            if (a.preview === 'pdf' || (a.preview === 'image' && a.thumbnail)) out.push({ id: a.id, kind: a.preview, bytes: a.byteCount });
        }
    }
    return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** A tus `Upload-Metadata` value: `key base64(value)` pairs. */
const tusMetadata = (pairs) => Object.entries(pairs).map(([k, v]) => `${k} ${Buffer.from(String(v), 'utf8').toString('base64')}`).join(',');

// ── Scenarios ──────────────────────────────────────────────────────────
const isOk = (status) => status >= 200 && status < 300;
const listCheck = (b) => (Array.isArray(b?.items) && b.items.length > 0 ? null : 'a list answered no rows');

/** One request; a sample is `{ ok, status, ms, problem }`. */
const single = (method, urlFor, check, extra = {}) => async (run) => {
    const spec = typeof urlFor === 'function' ? urlFor(run) : { path: urlFor };
    const r = await call(method, spec.path, { body: spec.body, headers: spec.headers });
    const problem = isOk(r.status) && check ? check(bodyOf(r), r) : null;
    if (isOk(r.status) && extra.after) extra.after(bodyOf(r), r);
    return { ok: isOk(r.status) && !problem, status: r.status, ms: r.ms, problem, bytes: r.raw.length, gzipped: r.gzipped, raw: r.raw };
};

/** Several requests the page fires together; a sample is their wall clock. */
const parallel = (paths, check) => async () => {
    const started = performance.now();
    const rs = await Promise.all(paths().map((p) => call('GET', p)));
    const ms = performance.now() - started;
    const bad = rs.find((r) => !isOk(r.status));
    const problem = bad ? null : (check?.(rs.map(bodyOf)) ?? null);
    return { ok: !bad && !problem, status: bad ? bad.status : 200, ms, problem };
};

/** The Analytics page's default window (3.6a): the twelve weeks ending today, UTC days. */
const analyticsWindow = () => {
    const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    return `from=${day(-83)}&to=${day(0)}`;
};

/** A document request, then the requests its page fires together (a first load). */
const documentThen = (doc, paths) => async () => {
    const started = performance.now();
    const d = await call('GET', doc, { headers: { accept: 'text/html' } });
    if (!isOk(d.status)) return { ok: false, status: d.status, ms: performance.now() - started };
    const rs = await Promise.all(paths().map((p) => call('GET', p)));
    const ms = performance.now() - started;
    const bad = rs.find((r) => !isOk(r.status));
    return { ok: !bad, status: bad ? bad.status : 200, ms };
};

/** A date of time off far ahead (3.5b's write scenario): one per sample, never one an earlier run recorded. */
const TIME_OFF_BASE = Date.UTC(2120, 0, 1) + (Math.floor(Date.now() / 60_000) % 100_000) * 4 * 86_400_000;
const timeOffDay = (run) => new Date(TIME_OFF_BASE + run * 86_400_000).toISOString().slice(0, 10);

function scenarioRunners(w) {
    const listQ = (q) => api(`/work-items?${q}`);
    const p = w.project.id;
    const versions = new Map(w.open.map((r) => [r.id, r.version]));
    const [editItem, moveItem, reorderItem, anchor] = w.open;
    const bulkIds = w.open.slice(4, 104).map((r) => r.id);
    // The item `upload-start` starts its uploads on: an open one no other write touches.
    const uploadItem = w.open[104] ?? w.open[w.open.length - 1];
    const myWork = ['reviewerId=me', `assigneeId=${w.userId}`, 'waitingOnId=me', `createdById=${w.userId}`, 'watching=me', `assigneeId=${w.userId}&due=soon`].map(
        (f) => listQ(`${f}&stateCategory=${OPEN_CATEGORIES}&order=manual&limit=25`),
    );
    const columns = () => w.bigStates.map((s) => listQ(`projectId=${w.big.id}&stateId=${s.id}&order=manual&limit=50`));
    // 4.3a: the rows read's 20 ids, and the live scenarios' open streams (made on first use, kept).
    const placeIds = w.open.slice(0, 20).map((r) => r.id);
    const live = { delivery: null, fanout: null };
    /** Edit the `edit` scenario's item, then wait until every stream has its notice: the time to the last. */
    const editAndAwait = async (run, streams, tag) => {
        const before = versions.get(editItem.id);
        const started = performance.now();
        const arrivals = streams.map((st) => st.waitFor(noticeFor(editItem.id, before), 10_000).then((ev) => (ev ? performance.now() : null)));
        const r = await call('PATCH', api(`/work-items/${editItem.id}`), {
            body: { title: `${editItem.title.slice(0, 150)} (perf ${tag} ${run})` },
            headers: { 'if-match': `"${before}"` },
        });
        if (!isOk(r.status)) return { ok: false, status: r.status, ms: NaN };
        versions.set(editItem.id, bodyOf(r).version);
        const times = await Promise.all(arrivals);
        const missed = times.filter((t) => t === null).length;
        if (missed) return { ok: false, status: r.status, ms: NaN, problem: `${missed} of ${streams.length} streams received no notice within 10 s` };
        return { ok: true, status: r.status, ms: Math.max(...times) - started };
    };
    let timelineExtra = null;
    let roadmapExtra = null;
    let exportExtra = null;
    let dashboardVersion = w.dashboard.version;
    let resultVersion = w.record.resultVersion;
    // The default composition's first three widgets, sent whole by every layout write (3.6d).
    const dashboardWidgets = [
        { type: 'COUNTS', config: { scope: { filters: {} }, window: { kind: 'weeks', weeks: 12 } }, position: { x: 0, y: 0 }, size: { w: 12, h: 3 } },
        { type: 'THROUGHPUT', config: { scope: { filters: {} }, window: { kind: 'weeks', weeks: 12 }, bin: 'week' }, position: { x: 0, y: 3 }, size: { w: 6, h: 6 } },
        { type: 'CYCLE_TIME', config: { scope: { filters: {} }, window: { kind: 'weeks', weeks: 12 } }, position: { x: 6, y: 3 }, size: { w: 6, h: 6 } },
    ];
    return {
        'list-project': single('GET', listQ(`projectId=${p}&order=manual&limit=50`), listCheck),
        'list-workspace-due': single('GET', listQ(`stateCategory=${OPEN_CATEGORIES}&priority=HIGH,URGENT&order=due&limit=50`), listCheck),
        'list-custom-field-sort': single('GET', listQ(`projectId=${p}&order=cf:${w.selectField.id}&limit=50`), listCheck),
        'list-q': single('GET', listQ(`q=${encodeURIComponent(SEARCH_QUERY)}&order=manual&limit=50`), listCheck),
        'board-column': single('GET', listQ(`projectId=${w.big.id}&stateId=${w.todo.id}&order=manual&limit=50`), listCheck),
        'board-load': documentThen(`/t/${slug}/projects/${w.big.keyPrefix}`, columns),
        search: single('GET', api(`/search?q=${encodeURIComponent(SEARCH_QUERY)}&limit=20`), (b) => (Array.isArray(b?.results ?? b?.hits ?? b) || typeof b === 'object' ? null : 'search answered no body')),
        detail: single('GET', api(`/work-items/${w.item.id}`), (b) => (b?.id === w.item.id ? null : 'the detail answered another item')),
        // Attachments (4.4b): the detail's Attachments section on an item that has some, and the palette's file-name search.
        'attachments-list': single('GET', api(`/work-items/${w.attachmentItem.id}/attachments`), (b) =>
            Array.isArray(b?.attachments) && b.attachments.length > 0 ? null : 'the attachments read answered none',
        ),
        // Checklist records (4.5b): a project's first page of the Records tab, and the 300-check record whole.
        'checklist-records-list': single('GET', api(`/checklist-records?projectId=${p}`), (b) => (Array.isArray(b?.records) && b.records.length > 0 ? null : 'the checklist records list answered none')),
        'checklist-record-open': single('GET', api(`/checklist-records/${w.record.id}`), (b) => (b?.counts?.checks === 300 ? null : 'the checklist record answered other than 300 checks')),
        'search-files': single('GET', api(`/search/files?q=${encodeURIComponent(FILE_SEARCH_QUERY)}&limit=20`), (b) =>
            Array.isArray(b?.hits) && b.hits.length > 0 ? null : 'the file-name search answered no hits',
        ),
        'detail-sheet': parallel(() => [
            api(`/work-items/${w.item.id}`),
            api(`/work-items/${w.item.id}/comments`),
            api(`/work-items/${w.item.id}/activity`),
            listQ(`parentId=${w.item.id}&order=manual&limit=100`),
            api(`/projects/${p}/custom-fields?includeArchived=1`),
        ]),
        'my-work': parallel(() => myWork),
        timeline: single(
            'GET',
            api(`/work-items/timeline?${w.timeline.query}`, w.timeline.slug),
            (b, r) => {
                // Decisions 418 and 419: the compact form, and no engine result (the browser computes it).
                const counts = timelineAnswerCounts(b);
                if (counts.problem) return counts.problem;
                // Decision 420: the answer's size is budgeted, raw and gzipped. An answer the server sent
                // uncompressed is gzipped here, so the gzipped budget is never left unjudged.
                const plain = r.gzipped ? gunzipSync(r.raw) : r.raw;
                timelineExtra = { rows: counts.rows, contextRows: counts.contextRows, edges: counts.edges, served: r.gzipped ? 'gzip' : 'identity', gzipBytes: r.gzipped ? r.raw.length : gzipSync(plain).length, bytes: plain.length };
                return null;
            },
        ),
        // The roadmap (3.2c): the whole workspace, as the Roadmap page first reads it.
        roadmap: single('GET', api('/roadmap'), (b, r) => {
            if (!Array.isArray(b?.projects) || !Array.isArray(b?.initiatives)) return 'the roadmap answered no projects';
            roadmapExtra = { projects: b.projects.length, initiatives: b.initiatives.length, milestones: b.milestones?.length ?? 0, gzipBytes: r.gzipped ? r.raw.length : null, bytes: (r.gzipped ? gunzipSync(r.raw) : r.raw).length };
            return null;
        }),
        // Time (3.4d's scenarios, budgets in the decision-167 terms the 3.4 map names): the heavy member's last
        // week (My time), the time of an item in it, and Time totals of the quarter ending with that week, by
        // project (as a Member: no money).
        'time-week': single('GET', api(`/time-entries?week=${w.timeWeek}`), (b) => (Array.isArray(b?.entries) && b.entries.length > 0 ? null : 'the week answered no entries')),
        'time-item': single('GET', api(`/work-items/${w.timeItem.id}/time`), (b) => (Array.isArray(b?.entries) && b.entries.length > 0 ? null : "the item's time answered no entries")),
        'time-totals': single(
            'GET',
            api(`/time-totals?from=${dayOf(Date.parse(w.timeWeek + 'T00:00:00Z') + 6 * DAY_MS - 90 * DAY_MS)}&to=${dayOf(Date.parse(w.timeWeek + 'T00:00:00Z') + 6 * DAY_MS)}&groupBy=project`),
            (b) => (Array.isArray(b?.groups) && b.groups.length > 0 ? null : 'Time totals answered no groups'),
        ),
        // The time export (decision 559): CSV of the longest window ending with last week that the export answers,
        // as a Member (no money; descriptions of the heavy member's own entries).
        'time-export': single(
            'GET',
            () => ({ path: api(`/time-totals/export?format=csv&from=${w.timeExport.from}&to=${w.timeExport.to}`) }),
            (b, r) => {
                if (!String(r.headers['content-type'] ?? '').startsWith('text/csv')) return 'the export answered no CSV';
                const text = typeof b === 'string' ? b : '';
                if (text.length === 0) return 'the export answered an empty file';
                exportExtra = { ...w.timeExport, bytes: (r.gzipped ? gunzipSync(r.raw) : r.raw).length, gzipBytes: r.gzipped ? r.raw.length : null };
                return null;
            },
        ),
        // Workload (3.5b): every member's twelve weeks from this week, as the Workload page first reads it.
        workload: single('GET', api('/workload?weeks=12'), (b) => (Array.isArray(b?.people) && Array.isArray(b?.weeks) && b.weeks.length === 12 ? null : 'the workload answered no people')),
        // Analytics (3.6a): the page's default window, the twelve weeks ending today.
        'analytics-throughput': single('GET', api(`/analytics/throughput?${analyticsWindow()}&bin=week`), (b) => (Array.isArray(b?.bins) ? null : 'throughput answered no bins')),
        'analytics-flow': single('GET', api(`/analytics/flow?projectId=${w.big.id}&${analyticsWindow()}&burnUp=1`), (b) => (Array.isArray(b?.days) && b?.burnUp ? null : 'flow answered no days')),
        // Time waiting (3.6b, decision 337): the largest project's twelve weeks, as the page first reads it (the heavy member: its own row).
        'analytics-waiting': single('GET', api(`/analytics/waiting?projectId=${w.big.id}&${analyticsWindow()}`), (b) => (b?.self && Array.isArray(b.self.waitingNowItems) ? null : 'time waiting answered no row')),
        // Forecasting (3.6c): the largest project's open items, its default history, share and record.
        'analytics-forecast': single('GET', api(`/analytics/forecast?projectId=${w.big.id}`), (b) => (b && (b.likely || b.refused) ? null : 'the forecast answered neither dates nor a refusal')),
        create: single('POST', (run) => ({ path: api('/work-items'), body: { projectId: p, typeId: w.typeId, title: `Perf harness create ${run}`, description: 'Задачата на проекта and a description to index.' } }), null),
        edit: single(
            'PATCH',
            (run) => ({ path: api(`/work-items/${editItem.id}`), body: { title: `${editItem.title.slice(0, 150)} (perf ${run})` }, headers: { 'if-match': `"${versions.get(editItem.id)}"` } }),
            null,
            { after: (b) => versions.set(editItem.id, b.version) },
        ),
        move: single('POST', (run) => ({ path: api(`/work-items/${moveItem.id}/move`), body: { stateId: run % 2 === 0 ? w.started.id : w.unstarted.id } }), null),
        reorder: single('POST', (run) => ({ path: api(`/work-items/${reorderItem.id}/move`), body: { position: run % 2 === 0 ? { afterId: anchor.id } : { beforeId: anchor.id } } }), null),
        // Time off (3.5a), run last: one whole day of the heavy member's own, a date no earlier run recorded.
        'time-off-set': single('PUT', (run) => ({ path: api('/time-off/days'), body: { days: [{ day: timeOffDay(run), minutes: null, type: 'VACATION' }] } }), null),
        'bulk-state': single('POST', (run) => ({ path: api('/work-items/bulk/state'), body: { workItemIds: bulkIds, stateId: run % 2 === 0 ? w.unstarted.id : w.backlog.id } }), null),
        // Adding time (3.4d's write scenario): one minute on a day of its own far ahead, so no day fills across runs.
        'time-add': single('POST', (run) => ({ path: api('/time-entries'), body: { workItemId: w.timeItem.id, workDate: dayOf(Date.UTC(2099, 0, 1) + (Math.abs(run) % 1000) * DAY_MS), minutes: 1 } }), null),
        // A check result (4.5b), run last: the 300-check record's first check, on the version the last write left.
        'check-result-save': single(
            'PUT',
            (run) => ({ path: api(`/checklist-records/${w.record.id}/results/${w.record.checkId}`), body: { value: run % 2 === 0 ? 'FAILED' : 'PASSED' }, headers: { 'if-match': `"${resultVersion}"` } }),
            null,
            { after: (b) => (resultVersion = b.result.version) },
        ),
        // Dashboards (3.6d), run last: the heavy member's dashboard's whole widget list, on the version the last write left.
        'dashboard-widgets-set': single(
            'PUT',
            (run) => ({ path: api(`/dashboards/${w.dashboard.id}/widgets`), body: { widgets: dashboardWidgets.map((x, i) => (i === 0 ? { ...x, size: { w: 12, h: 3 + (run % 2) } } : x)) }, headers: { 'if-match': `"${dashboardVersion}"` } }),
            null,
            { after: (b) => (dashboardVersion = b.version) },
        ),
        // An upload started (4.4c, decision 519): the tus creation, which checks the scanner answers, reserves the
        // bytes and writes the upload's row. No byte is sent; the upload is cancelled outside the measurement, so
        // the item's 200 and the workspace's reservation never fill.
        'upload-start': async (run) => {
            const r = await call('POST', api('/uploads'), {
                headers: {
                    'tus-resumable': '1.0.0',
                    'upload-length': '4096',
                    'upload-metadata': tusMetadata({ filename: `perf-harness-${process.pid}-${run}.txt`, parent: 'WORK_ITEM', workItemId: uploadItem.id }),
                },
            });
            const location = typeof r.headers.location === 'string' ? r.headers.location : null;
            const problem = r.status === 201 && !location ? 'the creation answered no Location' : r.status === 503 ? 'the scanner does not answer (clamd beside the harness?)' : null;
            if (location) {
                const path = location.startsWith('http') ? new URL(location).pathname : location.startsWith('/') ? location : `${api('/uploads')}/${location}`;
                const gone = await call('DELETE', path, { headers: { 'tus-resumable': '1.0.0' } });
                if (!isOk(gone.status)) return { ok: false, status: gone.status, ms: NaN, problem: 'the started upload could not be cancelled' };
            }
            return { ok: r.status === 201 && !problem, status: r.status, ms: r.ms, problem };
        },
        // Automations (5.1d; the map's "an item update with ten matching rules, to the last execution's end"): the
        // item's title changed as the owner, then the execution log read until each of the scenario's ten rules
        // has finished its execution for the update (the seed's workspace rules run on it too, and are not
        // counted). The dispatch and the executions run in the worker, after the write's commit. It is the first
        // write: the writes after it emit thousands of events into a workspace with the seed's rules, which the
        // worker is still running long after (and which spend the workspace's hourly execution limit, decision
        // 622), so a sample taken behind them measures that queue, not the dispatch.
        'automation-dispatch': async (run) => {
            const a = w.automations;
            if (!a) return { ok: false, status: 'error', ms: NaN, problem: 'the harness made no automation rules' };
            const started = performance.now();
            const r = await call('PATCH', api(`/work-items/${a.item.id}`), { body: { title: `Perf harness automation item ${run}` }, headers: { cookie: a.cookie, 'if-match': `"${a.item.version}"` } });
            if (!isOk(r.status)) return { ok: false, status: r.status, ms: NaN, problem: null };
            a.item.version = bodyOf(r).version;
            const until = Date.now() + 30_000;
            for (;;) {
                const log = await call('GET', api('/automation-executions?limit=50'), { headers: { cookie: a.cookie } });
                if (!isOk(log.status)) return { ok: false, status: log.status, ms: NaN, problem: 'the execution log did not answer' };
                const { done, finished } = automationSampleDone(bodyOf(log).items ?? [], { itemId: a.item.id, ruleIds: a.ruleIds, seen: a.seen });
                if (done) {
                    const ms = performance.now() - started;
                    for (const e of done) a.seen.add(e.id);
                    const failed = done.find((e) => e.status !== 'SUCCEEDED');
                    return { ok: !failed, status: 200, ms, problem: failed ? `an execution ended ${failed.status} (${failed.failureReason ?? 'no reason'})` : null };
                }
                // Not finished in 30 s: every later sample would wait on the same worker, so the
                // scenario stops here (`takeSamples`) and the run fails for the samples it did not take.
                if (Date.now() > until) return { ok: false, status: 'error', ms: NaN, problem: `${finished} of ${AUTOMATION_RULES} rules' executions finished in 30 s (is the worker running, or its queue behind?)`, stop: true };
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
        },
        // "Create work items" from ten shapes (4.2c): one all-or-nothing create of ten items in a project of its own, as the dialog sends it.
        'canvas-create-items-10': single(
            'POST',
            (run) => ({
                path: api(`/pages/${w.itemsCanvas.id}/canvas/work-items`),
                body: { projectId: w.itemsCanvas.projectId, typeId: w.typeId, items: Array.from({ length: 10 }, (_, i) => ({ shapeId: `shape:perf_${process.pid}_${run}_${i}`, title: `Perf harness canvas item ${run}.${i + 1}` })) },
                headers: { cookie: w.itemsCanvas.cookie },
            }),
            (b) => (Array.isArray(b?.items) && b.items.length === 10 ? null : 'the create answered fewer than ten items'),
            { after: (b) => w.itemsCanvas.made.push(...b.items.map((x) => x.workItemId)) },
        ),
        // A preview's first byte (4.4c, decision 519): the read route asked for one of the seed's files with bytes
        // (an image's stored preview copy, or a PDF), until the answer's headers arrive; the body is then drained.
        'file-preview': async (run) => {
            if (w.previews.length === 0) return { ok: false, status: 'error', ms: NaN, problem: 'the seed holds no file with bytes (seed with STORAGE_PROVIDER=local, or run seed:scale --file-bytes)' };
            const file = w.previews[Math.abs(run) % w.previews.length];
            const started = performance.now();
            const res = await request(`${base}${api(`/files/${file.id}?as=preview`)}`, { method: 'GET', dispatcher: agent, headers: { cookie } });
            const ms = performance.now() - started;
            const raw = Buffer.from(await res.body.arrayBuffer());
            const type = String(res.headers['content-type'] ?? '');
            const wanted = file.kind === 'pdf' ? 'application/pdf' : 'image/';
            const problem = res.statusCode !== 200 ? null : raw.length === 0 ? 'the preview answered no bytes' : type.startsWith(wanted) ? null : `the preview answered ${type || 'no type'}`;
            return { ok: res.statusCode === 200 && !problem, status: res.statusCode, ms, problem };
        },
        // A canvas opened (4.2b): its page read, the collaboration token, then the first sync of its 200 shapes, wall clock.
        'canvas-open': async () => {
            const started = performance.now();
            const page = await call('GET', api(`/pages/${w.canvas.id}`));
            if (!isOk(page.status)) return { ok: false, status: page.status, ms: NaN };
            if (bodyOf(page)?.page?.kind !== 'CANVAS') return { ok: false, status: page.status, ms: NaN, problem: 'the page read is not a canvas' };
            const minted = await call('POST', api(`/pages/${w.canvas.id}/collaboration-token`));
            if (!isOk(minted.status)) return { ok: false, status: minted.status, ms: NaN };
            const doc = new Y.Doc();
            const provider = await attachDocument(bodyOf(minted).documentName, bodyOf(minted).token, doc);
            const ms = performance.now() - started;
            if (!provider) return { ok: false, status: 'error', ms: NaN, problem: 'the canvas did not sync within 10 s' };
            const shapes = shapeCount(doc);
            provider.destroy();
            doc.destroy();
            return { ok: shapes >= CANVAS_SHAPES, status: 200, ms, problem: shapes >= CANVAS_SHAPES ? null : `the canvas synced ${shapes} shapes, not ${CANVAS_SHAPES}` };
        },
        // Live updates (4.3a, decision 440). Connect until the stream's first event (`ready`), then close.
        'stream-connect': async () => {
            const started = performance.now();
            const stream = await openNoticeStream(cookie);
            if (stream.status !== 200) return { ok: false, status: stream.status, ms: NaN };
            const ready = await stream.ready(10_000);
            const ms = performance.now() - started;
            await stream.close();
            return { ok: !!ready, status: 200, ms, problem: ready ? null : 'the stream sent no ready event' };
        },
        // A notice for 20 changed ids, until the rows read has answered (the client's one read per batch).
        'notice-place': single('GET', api(`/work-items/rows?ids=${placeIds.join(',')}`), (b) =>
            Array.isArray(b?.rows) && b.rows.length === placeIds.length && b.rows.every((r) => r.access === 'read') ? null : 'the rows read did not answer every id',
        ),
        // A write by the heavy member, until a second signed-in session's open stream receives its notice.
        'notice-delivery': async (run) => {
            if (!live.delivery) {
                const second = await signInAs(email);
                const stream = await openNoticeStream(second.cookie);
                if (stream.status !== 200) return { ok: false, status: stream.status, ms: NaN, problem: 'the watching stream did not open' };
                if (!(await stream.ready())) return { ok: false, status: 'error', ms: NaN, problem: 'the watching stream sent no ready event' };
                live.delivery = stream;
            }
            return editAndAwait(run, [live.delivery], 'delivery');
        },
        // 300 open streams in one workspace (30 accounts, ten each), one write, until the last stream receives it.
        'notice-fanout': async (run) => {
            if (!live.fanout) {
                const sessions = await Promise.all(fanoutAddresses().map((a) => signInAs(a)));
                const streams = [];
                for (const sess of sessions) {
                    for (let i = 0; i < FANOUT_STREAMS_PER_ACCOUNT; i++) {
                        const stream = await openNoticeStream(sess.cookie);
                        if (stream.status !== 200) {
                            // Close what opened, or the next attempt starts over the caps.
                            await Promise.all(streams.map((st) => st.close()));
                            return { ok: false, status: stream.status, ms: NaN, problem: `stream ${streams.length + 1} of ${FANOUT_ACCOUNTS * FANOUT_STREAMS_PER_ACCOUNT} did not open${stream.reason ? ` (${stream.reason})` : ''}` };
                        }
                        streams.push(stream);
                    }
                }
                const ready = await Promise.all(streams.map((st) => st.ready()));
                if (ready.some((r) => !r)) {
                    await Promise.all(streams.map((st) => st.close()));
                    return { ok: false, status: 'error', ms: NaN, problem: 'a fan-out stream sent no ready event' };
                }
                live.fanout = streams;
            }
            return editAndAwait(run, live.fanout, 'fanout');
        },
        _closeStreams: async () => {
            await Promise.all([live.delivery, ...(live.fanout ?? [])].filter(Boolean).map((st) => st.close()));
            live.delivery = null;
            live.fanout = null;
            if (canvasSocket) {
                canvasSocket.destroy();
                canvasSocket = null;
            }
        },
        _timelineExtra: () => timelineExtra,
        _roadmapExtra: () => roadmapExtra,
        _exportExtra: () => exportExtra,
    };
}

/** Warm a scenario, then take its samples one after another (`takeSamples`: a sample that says `stop` ends it). */
async function measure(id, runner, scenario) {
    const samples = samplesOverride ?? scenario.samples ?? budgets.samples;
    const warmup = warmupOverride ?? scenario.warmup ?? budgets.warmup;
    const { times, stopped, ...taken } = await takeSamples(runner, { samples, warmup });
    if (stopped) process.stderr.write(`perf: ${id} stopped: ${taken.problems.join('; ')}\n`);
    return { ...taken, summary: summarise(times) };
}

/**
 * The worker's queue, for the writes' pass when `automation-dispatch` runs (owner decision 780): released before the
 * writes (a run that died paused leaves no paused queue), paused once the scenario has measured, so the later writes
 * measure the write alone and not the seed's rules running beside it, and released when the writes end.
 */
function jobQueueControl() {
    if (!process.env.REDIS_URL) usage('automation-dispatch needs REDIS_URL, the worker\'s Redis (the harness pauses its queue after the scenario, decision 780)');
    const connection = new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
    const queue = new Queue(JOB_QUEUE_NAME, { connection });
    return {
        pause: async () => {
            const r = await pauseJobQueue(queue, { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now: () => Date.now() });
            process.stderr.write(`perf: the worker's queue paused for the later writes${r.settled ? '' : ` (${r.active} jobs still running after 30 s)`}\n`);
        },
        release: async () => {
            const { removed } = await releaseJobQueue(queue);
            if (removed > 0) process.stderr.write(`perf: the worker's queue resumed; ${removed} automation jobs the paused writes queued were removed\n`);
        },
        close: async () => {
            await queue.close();
            connection.disconnect();
        },
    };
}

async function runApi(world, writes) {
    const runners = scenarioRunners(world);
    const out = {};
    const jobs = writes && world.automations ? jobQueueControl() : null;
    if (jobs) await jobs.release();
    try {
        await runScenarios(runners, writes, out, jobs);
    } finally {
        if (jobs) {
            await jobs.release();
            await jobs.close();
        }
    }
    // The live scenarios' streams (4.3a) are closed with the pass that opened them.
    await runners._closeStreams();
    // The canvas scenario's items (4.2c) go with the pass that made them.
    if (writes && world.itemsCanvas) await world.itemsCanvas.removeItems();
    // The automation scenario's rules and item (5.1d) go with it too.
    if (writes && world.automations) await world.automations.remove();
    return out;
}

async function runScenarios(runners, writes, out, jobs) {
    for (const [id, scenario] of Object.entries(budgets.scenarios)) {
        if (only && !only.has(id)) continue;
        if (Boolean(scenario.write) !== writes) continue;
        const runner = runners[id];
        if (!runner) usage(`budgets.json names a scenario run.mjs does not know: ${id}`);
        const attempts = [];
        for (let attempt = 0; attempt <= budgets.reruns; attempt++) {
            const m = await measure(id, runner, scenario);
            // The answer's size (decision 420), judged beside the latency; a size budget with no size measured is refused.
            const size = id === 'timeline' ? runners._timelineExtra() : null;
            if (scenario.answerKB && !size) m.problems = [...(m.problems ?? []), "the answer's size was not measured"];
            const verdict = m.summary.count > 0 ? judge(m.summary, scenario, shape, budgets.tolerance, size) : null;
            const a = { ...m, verdict };
            if (id === 'timeline') {
                const t = size;
                if (t) a.extra = `(${world.timeline.label}: ${t.rows} items and ${t.contextRows} context rows, ${t.edges} relations, ${Math.round(t.bytes / 1024)} KB, ${Math.round(t.gzipBytes / 1024)} KB gzip${t.served === 'gzip' ? '' : ', gzipped by the harness: the server sent it uncompressed'})`;
                a.size = t;
            }
            if (id === 'roadmap') {
                const t = runners._roadmapExtra();
                if (t) a.extra = `(${t.projects} projects, ${t.initiatives} initiatives, ${t.milestones} milestones, ${Math.round(t.bytes / 1024)} KB, ${t.gzipBytes === null ? 'not compressed' : `${Math.round(t.gzipBytes / 1024)} KB gzip`})`;
                a.size = t;
            }
            if (id === 'time-export') {
                const t = runners._exportExtra();
                if (t) a.extra = `(${t.from} to ${t.to}, ${t.days} days, ${t.entries} entries, ${Math.round(t.bytes / 1024)} KB, ${t.gzipBytes === null ? 'not compressed' : `${Math.round(t.gzipBytes / 1024)} KB gzip`})`;
                a.size = t;
            }
            attempts.push(a);
            const sizeNote = size && scenario.answerKB ? ` answer=${Math.round(size.bytes / 1024)}/${scenario.answerKB.raw} KB gzip=${Math.round(size.gzipBytes / 1024)}/${scenario.answerKB.gzip} KB` : '';
            process.stderr.write(`perf: ${id} attempt ${attempt + 1}: n=${m.summary.count} p50=${m.summary.p50} p95=${m.summary.p95} ms${sizeNote}${verdict?.missed ? ' (missed)' : ''}\n`);
            // One automatic re-run, only for a budget miss on the run that enforces budgets (decision 168).
            if (!(args.enforce && verdict?.missed && verdict.blocking)) break;
        }
        out[id] = { label: scenario.label, reportedBecause: scenario.reportedBecause, knownFinding: knownFindingAt(scenario, shape) ?? undefined, attempts };
        // Decision 780: the writes after it measure the write alone.
        if (id === 'automation-dispatch' && jobs) await jobs.pause();
    }
}

/** Ten clients at once over the read scenarios: throughput, reported, never budgeted (map part 1.4). */
async function runConcurrency(world) {
    if (clients === 0) return null;
    const ids = ['list-project', 'board-column', 'search', 'detail'];
    const rounds = 25;
    const perScenario = Object.fromEntries(ids.map((id) => [id, []]));
    let failed = 0;
    const started = performance.now();
    await Promise.all(
        Array.from({ length: clients }, async () => {
            const runners = scenarioRunners(world);
            for (let r = 0; r < rounds; r++) {
                for (const id of ids) {
                    const s = await runners[id](r);
                    if (s.ok) perScenario[id].push(s.ms);
                    else failed++;
                }
            }
        }),
    );
    const seconds = Math.round((performance.now() - started) / 10) / 100;
    const requests = clients * rounds * ids.length;
    return { clients, requests, seconds, throughput: Math.round((requests / seconds) * 10) / 10, failed, scenarios: Object.fromEntries(ids.map((id) => [id, summarise(perScenario[id])])) };
}

// ── Browser timings (reported only) ────────────────────────────────────
function chromiumExecutable() {
    const configured = process.env.PW_CHROMIUM_PATH;
    if (!configured) return undefined;
    const names = new Set(['chrome', 'chromium', 'chrome-headless-shell', 'headless_shell']);
    const find = (dir, depth) => {
        if (depth < 0) return undefined;
        const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
        for (const e of entries) if (names.has(e.name) && fs.statSync(path.join(dir, e.name)).isFile()) return path.join(dir, e.name);
        for (const e of entries) if (e.isDirectory()) {
            const f = find(path.join(dir, e.name), depth - 1);
            if (f) return f;
        }
        return undefined;
    };
    return fs.statSync(configured).isFile() ? configured : find(configured, 4);
}

async function runBrowser(discovered, jar) {
    let world = discovered;
    const { chromium } = await import('@playwright/test');
    const executablePath = chromiumExecutable();
    const browser = await chromium.launch(executablePath ? { executablePath } : {});
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addCookies([...jar].map(([name, value]) => ({ name, value, url: base })));
    const runs = intArg('browser-runs') ?? budgets.browser.runs;
    const layoutKey = (viewKey) => `islestone:work-items:layout:${viewKey}`;
    const timed = async (fn) => {
        const times = [];
        let error = null;
        for (let i = 0; i < runs + 2; i++) {
            const page = await context.newPage();
            try {
                const ms = await fn(page);
                if (i >= 2) times.push(ms); // two unrecorded runs warm the browser's caches
            } catch (err) {
                error = String(err?.message ?? err).split('\n')[0].slice(0, 200);
            } finally {
                await page.close();
            }
            // A scenario that cannot reach its mark stops at once rather than waiting out every run.
            if (error) break;
        }
        return { summary: summarise(times), error };
    };
    const withLayout = async (page, viewKey, layout) => {
        await page.addInitScript(([k, v]) => window.localStorage.setItem(k, JSON.stringify(v)), [layoutKey(viewKey), layout]);
    };
    // Read the marks again: an earlier run's writes may have moved or renamed an item.
    const first = (await getJson(`/work-items?projectId=${world.project.id}&order=manual&limit=1`)).items[0];
    world = { ...world, columns: await firstCards(world.big, world.bigStates) };
    const scenarios = {
        list: async (page) => {
            await withLayout(page, `project:${world.project.id}`, 'list');
            const t = Date.now();
            await page.goto(`${base}/t/${slug}/projects/${world.project.keyPrefix}`, { waitUntil: 'commit' });
            await page.getByRole('main').getByText(first.title, { exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 });
            return Date.now() - t;
        },
        board: async (page) => {
            await withLayout(page, `project:${world.big.id}`, 'board');
            const t = Date.now();
            await page.goto(`${base}/t/${slug}/projects/${world.big.keyPrefix}`, { waitUntil: 'commit' });
            const board = page.getByRole('main').getByRole('region', { name: 'Board' });
            for (const c of world.columns.filter((col) => col.first)) {
                await board.getByRole('region', { name: c.state.name, exact: true }).getByRole('button', { name: `${c.first.key}: ${c.first.title}`, exact: true }).waitFor({ state: 'visible', timeout: 30_000 });
            }
            return Date.now() - t;
        },
        // A list row's title links to the full page; the sheet opens from a board card (as tests/e2e/work-items.spec.ts opens it).
        detail: async (page) => {
            await withLayout(page, `project:${world.big.id}`, 'board');
            await page.goto(`${base}/t/${slug}/projects/${world.big.keyPrefix}`);
            const c = world.columns.find((col) => col.first);
            const card = page.getByRole('main').getByRole('region', { name: 'Board' }).getByRole('button', { name: `${c.first.key}: ${c.first.title}`, exact: true });
            await card.waitFor({ state: 'visible', timeout: 30_000 });
            const t = Date.now();
            await card.click();
            await page.getByTestId('work-item-sheet-body').getByRole('heading', { name: c.first.title }).waitFor({ state: 'visible', timeout: 30_000 });
            return Date.now() - t;
        },
        timeline: async (page) => {
            await withLayout(page, world.timeline.viewKey, 'timeline');
            const t = Date.now();
            await page.goto(`${base}${world.timeline.page}`, { waitUntil: 'commit' });
            await page.getByRole('main').getByRole('region', { name: 'Timeline chart' }).locator('.isl-timeline-bar').first().waitFor({ state: 'visible', timeout: 30_000 });
            return Date.now() - t;
        },
    };
    const out = {};
    for (const [id, b] of Object.entries(budgets.browser.scenarios)) {
        if (!scenarios[id]) usage(`budgets.json names a browser scenario run.mjs does not know: ${id}`);
        const r = await timed(scenarios[id]);
        out[id] = { label: b.label, target: b.p95, ...r, extra: id === 'timeline' ? `(${world.timeline.label}, ${world.timeline.count} items)` : undefined };
        process.stderr.write(`perf: browser ${id}: n=${r.summary.count} p50=${r.summary.p50} p95=${r.summary.p95} ms${r.error ? ` (error: ${r.error})` : ''}\n`);
    }
    await browser.close();
    return { runs, scenarios: out };
}

// ── Main ───────────────────────────────────────────────────────────────
const startedAt = new Date().toISOString();
const { userId, jar } = await signIn();
const world = await discover(userId);
process.stderr.write(`perf: signed in as ${email}; project ${world.project.keyPrefix} (${world.project.total}), large ${world.big.keyPrefix} (${world.big.total}), timeline ${world.timeline.label} (${world.timeline.count})\n`);

// Reads, the concurrent pass and the browser first; the writes last, so the
// rows they add and the vacuum they cause never sit under a read's figures.
const reads = args['skip-api'] ? {} : await runApi(world, false);
const concurrency = args['skip-api'] ? null : await runConcurrency(world);
const browser = args.browser ? await runBrowser(world, jar) : null;
const writes = args['skip-api'] ? {} : await runApi(world, true);
const scenarios = { ...reads, ...writes };
let ratios = [];
if (args.compare) {
    const baseline = JSON.parse(fs.readFileSync(args.compare, 'utf8'));
    const pick = (all) => Object.fromEntries(Object.entries(all ?? {}).map(([id, s]) => [id, { summary: s.attempts?.[s.attempts.length - 1]?.summary }]));
    ratios = judgeRatios(pick(scenarios), pick(baseline.scenarios), budgets.ratios ?? [], budgets.tolerance);
}
// A browser scenario that measured nothing is a refusal too (reported figures, but a run must measure).
const browserRefusals = Object.entries(browser?.scenarios ?? {}).filter(([, b]) => b.summary.count < browser.runs);
const verdict = verdictOf({ scenarios, ratios, enforce: args.enforce });
for (const [id, b] of browserRefusals) verdict.refused.push({ id: `browser:${id}`, reasons: [`${b.summary.count} of ${browser.runs} runs measured${b.error ? `: ${b.error}` : ''}`] });
if (browserRefusals.length) verdict.failed = true;
if (!args['skip-api'] && Object.keys(scenarios).length === 0) {
    verdict.refused.push({ id: 'api', reasons: ['no scenario ran'] });
    verdict.failed = true;
}

const summary = {
    version: 1,
    shape,
    baseUrl: base,
    signedInAs: email,
    startedAt,
    finishedAt: new Date().toISOString(),
    enforce: args.enforce,
    tolerance: budgets.tolerance,
    overrides: { samples: samplesOverride ?? null, warmup: warmupOverride ?? null, only: only ? [...only] : null },
    targets: { project: world.project.keyPrefix, projectItems: world.project.total, largeProject: world.big.keyPrefix, largeProjectItems: world.big.total, timeline: { scope: world.timeline.label, items: world.timeline.count } },
    scenarios,
    ratios,
    concurrency,
    browser,
    verdict,
};
const markdown = renderMarkdown(summary);
fs.mkdirSync(args.out, { recursive: true });
fs.writeFileSync(path.join(args.out, 'perf-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
fs.writeFileSync(path.join(args.out, 'perf-summary.md'), markdown);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
process.stdout.write(markdown);
await agent.close();
await streamAgent.close();
process.exit(verdict.failed ? 1 : 0);
