/**
 * The first-load JavaScript check (sub-phase 4.2a; `scripts/first-load-js.mjs`;
 * `docs/canvas.md`, "The bundle"): a route whose first load grows by more than
 * 1 KB (gzip) over its record fails, as does an unrecorded route and any
 * route whose first load carries tldraw or (5.1c) React Flow. Measured against
 * a planted `.next`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { compare, GROWTH_ALLOWED_BYTES, measure, REACT_FLOW_MARKER, recordOf, TLDRAW_MARKER } from '../../scripts/first-load-js.mjs';

/** A planted `.next` with two routes sharing a root chunk. */
function plantNext(pageBody: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'first-load-'));
    const write = (rel: string, body: string) => {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), body);
    };
    write('build-manifest.json', JSON.stringify({ rootMainFiles: ['static/chunks/root.js'] }));
    write('static/chunks/root.js', 'root();');
    for (const [route, body] of Object.entries(pageBody)) {
        const chunk = `static/chunks/${route.replace(/\W/g, '_')}.js`;
        write(chunk, body);
        const manifest = { [`${route}/page`]: { entryJSFiles: { '[project]/src/app/layout': ['static/chunks/root.js'], [`[project]/src/app${route}/page`]: [chunk, 'static/x.css'] } } };
        write(`server/app${route}/page_client-reference-manifest.js`, `globalThis.__RSC_MANIFEST = globalThis.__RSC_MANIFEST || {};\nglobalThis.__RSC_MANIFEST[${JSON.stringify(`${route}/page`)}] = ${JSON.stringify(manifest[`${route}/page`])};\n`);
    }
    return dir;
}

describe('first-load JavaScript', () => {
    it('measures each route as its root files plus its entry chunks, in gzip bytes', () => {
        const dir = plantNext({ '/a': 'a();', '/b': 'bbbb();' });
        try {
            const m = measure(dir);
            expect(Object.keys(m)).toEqual(['/a', '/b']);
            expect(m['/a']).toEqual({
                files: 2,
                bytes: 'root();'.length + 'a();'.length,
                gzip: gzipSync('root();', { level: 9 }).length + gzipSync('a();', { level: 9 }).length,
                tldraw: false,
                reactFlow: false,
            });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('fails on growth past the allowance, an unrecorded route and tldraw or React Flow in a first load', () => {
        const dir = plantNext({ '/a': 'a();', '/b': `x("${TLDRAW_MARKER}");`, '/c': 'c();', '/d': `y("${REACT_FLOW_MARKER}");` });
        try {
            const m = measure(dir);
            const { problems, notes } = compare(m, {
                '/a': { gzip: m['/a']!.gzip - GROWTH_ALLOWED_BYTES - 1 },
                '/b': { gzip: m['/b']!.gzip },
                '/d': { gzip: m['/d']!.gzip },
                '/gone': { gzip: 1 },
            });
            expect(problems).toEqual([
                `/a: first load grew by ${GROWTH_ALLOWED_BYTES + 1} gzip bytes (${m['/a']!.gzip - GROWTH_ALLOWED_BYTES - 1} -> ${m['/a']!.gzip}), more than ${GROWTH_ALLOWED_BYTES}`,
                `/b: its first load carries tldraw (${TLDRAW_MARKER}); load the editor with next/dynamic only`,
                `/c: not in the record (${m['/c']!.gzip} gzip bytes); record it with --write`,
                `/d: its first load carries React Flow (${REACT_FLOW_MARKER}); load the flow view with next/dynamic only`,
            ]);
            expect(notes).toEqual(['/gone: recorded but no longer built']);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('passes growth within the allowance and any shrink', () => {
        const dir = plantNext({ '/a': 'a();' });
        try {
            const m = measure(dir);
            expect(compare(m, { '/a': { gzip: m['/a']!.gzip - GROWTH_ALLOWED_BYTES } }).problems).toEqual([]);
            expect(compare(m, { '/a': { gzip: m['/a']!.gzip + 5000 } }).problems).toEqual([]);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("keeps the record's $comment through a rewrite, and never reads it as a route", () => {
        const dir = plantNext({ '/a': 'a();' });
        try {
            const m = measure(dir);
            const previous = { $comment: 'why the record holds what it holds', '/a': { gzip: 1, bytes: 1 }, '/gone': { gzip: 1, bytes: 1 } };
            const record = recordOf(m, previous);
            expect(record).toEqual({ $comment: 'why the record holds what it holds', '/a': { gzip: m['/a']!.gzip, bytes: m['/a']!.bytes } });
            expect(Object.keys(record)[0]).toBe('$comment');
            expect(compare(m, record)).toEqual({ problems: [], notes: [] });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
