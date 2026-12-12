#!/usr/bin/env node
/**
 * Each route's first-load JavaScript, read from `next build`'s manifests, and
 * the check that holds it (sub-phase 4.2a; docs/canvas.md, "The bundle";
 * docs/porting/maps/4.2.md, "The dynamic import and the bundle").
 *
 * tldraw is several megabytes of JavaScript. It must never reach a route's
 * first load: the canvas loads it with `next/dynamic` after the page shell,
 * and no other route loads it at all. Islestone had no bundle budget before
 * the canvas; this is the first, scoped to what the canvas could break.
 *
 * A route's first load is the files the browser fetches before the page runs:
 * the root main files (`build-manifest.json`'s `rootMainFiles`) and every
 * entry chunk its client reference manifest names for the route's segments
 * (`.next/server/app/<route>/page_client-reference-manifest.js`,
 * `entryJSFiles`: the root layout, the error and not-found boundaries, the
 * group layouts and the page). A chunk loaded later by a dynamic import is
 * not in it. Sizes are gzip bytes (level 9, deterministic), as the browser
 * downloads them, and the raw bytes beside them.
 *
 *   node scripts/first-load-js.mjs                    print every route
 *   node scripts/first-load-js.mjs --write <file>     record the figures
 *   node scripts/first-load-js.mjs --check <file>     the Build job's check
 *
 * `--check` fails when:
 *   - a route's first load grows by more than 1 KB (gzip) over its recorded
 *     figure. Growth that is meant is recorded again (`--write`) in the same
 *     pull request, so it is a reviewed line in the diff, never silent;
 *   - a route is built that the record does not hold (record it);
 *   - any route's first load carries tldraw: a chunk holding the class name
 *     of tldraw's licence watermark, `tl-watermark_SEE-LICENSE`, which only
 *     tldraw's editor carries;
 *   - any route's first load carries React Flow (sub-phase 5.1c): a chunk
 *     holding the class name of its attribution, `react-flow__attribution`,
 *     which only React Flow's own code carries. The automation flow view
 *     loads it with `next/dynamic`.
 * A recorded route that is no longer built is reported, not failed.
 *
 * The record may carry a `$comment` (why it holds what it holds: decision 444
 * recorded the canvas build once). Keys starting with `$` are not routes:
 * the check skips them and `--write` keeps them.
 *
 * Written fresh for Islestone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

/** How much a route's first load may grow over its record before the check fails (gzip bytes). */
export const GROWTH_ALLOWED_BYTES = 1024;
/** A string only tldraw's editor carries: its watermark's class (`LicenseManager.className`). */
export const TLDRAW_MARKER = 'tl-watermark_SEE-LICENSE';
/** A string only React Flow carries: its attribution's class (5.1c). */
export const REACT_FLOW_MARKER = 'react-flow__attribution';

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** The record at `file`, or an empty one when there is none (read once: no check-then-read race). */
function readJsonIfPresent(file) {
    try {
        return readJson(file);
    } catch (error) {
        if (error && error.code === 'ENOENT') return {};
        throw error;
    }
}

/** Every `page_client-reference-manifest.js` under `.next/server/app`. */
function clientManifests(nextDir) {
    const out = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) walk(full);
            else if (e.name === 'page_client-reference-manifest.js') out.push(full);
        }
    };
    walk(path.join(nextDir, 'server', 'app'));
    return out.sort();
}

/** The route a client reference manifest names, and the entry chunks it lists. */
function readClientManifest(file) {
    const sandbox = {};
    // The file is `globalThis.__RSC_MANIFEST[route] = {...}`, written by next build.
    new Function('globalThis', fs.readFileSync(file, 'utf8'))(sandbox);
    const manifest = sandbox.__RSC_MANIFEST ?? {};
    const [route] = Object.keys(manifest);
    if (!route) throw new Error(`${file}: no route in the manifest`);
    const files = new Set();
    for (const chunks of Object.values(manifest[route].entryJSFiles ?? {})) for (const c of chunks) files.add(c);
    return { route: route.replace(/\/page$/, '') || '/', files };
}

/**
 * Every route's first load: `{ [route]: { files, bytes, gzip, tldraw, reactFlow } }`,
 * routes sorted. `tldraw` and `reactFlow` are true when a first-load chunk
 * carries the package's marker.
 */
export function measure(nextDir) {
    const build = readJson(path.join(nextDir, 'build-manifest.json'));
    const root = new Set(build.rootMainFiles ?? []);
    const sizes = new Map();
    const sizeOf = (rel) => {
        if (!sizes.has(rel)) {
            const body = fs.readFileSync(path.join(nextDir, rel));
            sizes.set(rel, { bytes: body.length, gzip: gzipSync(body, { level: 9 }).length, tldraw: body.includes(TLDRAW_MARKER), reactFlow: body.includes(REACT_FLOW_MARKER) });
        }
        return sizes.get(rel);
    };
    const routes = {};
    for (const file of clientManifests(nextDir)) {
        const { route, files } = readClientManifest(file);
        const all = new Set([...root, ...files].filter((f) => f.endsWith('.js')));
        let bytes = 0;
        let gzip = 0;
        let tldraw = false;
        let reactFlow = false;
        for (const f of all) {
            const s = sizeOf(f);
            bytes += s.bytes;
            gzip += s.gzip;
            tldraw ||= s.tldraw;
            reactFlow ||= s.reactFlow;
        }
        routes[route] = { files: all.size, bytes, gzip, tldraw, reactFlow };
    }
    return Object.fromEntries(Object.entries(routes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** A key of the record that is not a route (`$comment`). */
function isNote(key) {
    return key.startsWith('$');
}

/** The record `--write` stores: the previous record's `$` keys, then every route measured. */
export function recordOf(measured, previous) {
    const kept = Object.entries(previous).filter(([key]) => isNote(key));
    const routes = Object.entries(measured).map(([route, m]) => [route, { gzip: m.gzip, bytes: m.bytes }]);
    return Object.fromEntries([...kept, ...routes]);
}

/** The check: problems (failures) and notes (reported only). */
export function compare(measured, recorded) {
    const problems = [];
    const notes = [];
    for (const [route, m] of Object.entries(measured)) {
        if (m.tldraw) problems.push(`${route}: its first load carries tldraw (${TLDRAW_MARKER}); load the editor with next/dynamic only`);
        if (m.reactFlow) problems.push(`${route}: its first load carries React Flow (${REACT_FLOW_MARKER}); load the flow view with next/dynamic only`);
        const r = recorded[route];
        if (!r) {
            problems.push(`${route}: not in the record (${m.gzip} gzip bytes); record it with --write`);
            continue;
        }
        const growth = m.gzip - r.gzip;
        if (growth > GROWTH_ALLOWED_BYTES) problems.push(`${route}: first load grew by ${growth} gzip bytes (${r.gzip} -> ${m.gzip}), more than ${GROWTH_ALLOWED_BYTES}`);
    }
    for (const route of Object.keys(recorded)) if (!isNote(route) && !measured[route]) notes.push(`${route}: recorded but no longer built`);
    return { problems, notes };
}

function main(argv) {
    const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const nextDir = path.join(ROOT, '.next');
    const measured = measure(nextDir);
    const [mode, file] = argv;
    if (mode === '--write') {
        const target = path.resolve(file);
        const record = recordOf(measured, readJsonIfPresent(target));
        const routes = Object.keys(record).filter((key) => !isNote(key));
        fs.writeFileSync(target, `${JSON.stringify(record, null, 2)}\n`);
        console.log(`Recorded the first load of ${routes.length} routes in ${file}.`);
        return 0;
    }
    if (mode === '--check') {
        const { problems, notes } = compare(measured, readJson(path.resolve(file)));
        for (const n of notes) console.log(`note: ${n}`);
        if (problems.length > 0) {
            console.error(`First-load check FAILED:\n  ${problems.join('\n  ')}`);
            return 1;
        }
        console.log(`First-load check passed: ${Object.keys(measured).length} routes, none grew by more than ${GROWTH_ALLOWED_BYTES} gzip bytes, none carries tldraw or React Flow.`);
        return 0;
    }
    for (const [route, m] of Object.entries(measured)) console.log(`${String(m.gzip).padStart(8)} gzip ${String(m.bytes).padStart(9)} raw ${String(m.files).padStart(3)} files  ${route}`);
    return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exit(main(process.argv.slice(2)));
}
