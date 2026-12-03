#!/usr/bin/env node
/**
 * Copy the canvas's tldraw assets into `public/` (sub-phase 4.2a; decision
 * 382; `docs/canvas.md`, "Assets and fonts").
 *
 * The canvas editor serves tldraw's icon sprite and translations from the
 * app's own origin (`src/lib/canvas/assets.ts`, `CANVAS_ASSET_BASE`), never
 * from tldraw's CDN. This copies them from the installed `@tldraw/assets`
 * into `public/canvas-assets/<version>/` (gitignored; `npm run build` and
 * `npm run dev` run it first as `prebuild` / `predev`). The standalone server
 * and the app image serve `public/` as they always have (the Dockerfile's
 * `COPY --from=builder /app/public`, `scripts/start-standalone.mjs`).
 *
 * Only what the editor asks for is copied: `icons/icon/0_merged.svg` (every
 * icon is a fragment of it) and `translations/*.json`. Fonts are NOT copied:
 * no font file is shipped (decision 382; the editor maps its font slots to an
 * empty data URL and its font variables to Islestone's stacks). Embed icons
 * are not copied either: embeds are off.
 *
 * It refuses an installed version other than the one `src/lib/canvas/assets.ts`
 * names, so the served path and the files cannot disagree.
 *
 * Written fresh for Islestone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The version `src/lib/canvas/assets.ts` declares (read as text: this script runs before any build). */
export function declaredVersion(root = ROOT) {
    const src = fs.readFileSync(path.join(root, 'src/lib/canvas/assets.ts'), 'utf8');
    const m = /export const TLDRAW_VERSION = '([^']+)';/.exec(src);
    if (!m) throw new Error('src/lib/canvas/assets.ts declares no TLDRAW_VERSION');
    return m[1];
}

/** The files to copy, relative to the `@tldraw/assets` package. */
export function assetFiles(assetsDir) {
    const translations = fs
        .readdirSync(path.join(assetsDir, 'translations'))
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((f) => `translations/${f}`);
    return ['icons/icon/0_merged.svg', ...translations];
}

export function copyCanvasAssets(root = ROOT) {
    const version = declaredVersion(root);
    const assetsDir = path.join(root, 'node_modules', '@tldraw', 'assets');
    const installed = JSON.parse(fs.readFileSync(path.join(assetsDir, 'package.json'), 'utf8')).version;
    if (installed !== version) {
        throw new Error(`@tldraw/assets ${installed} is installed but src/lib/canvas/assets.ts names ${version}; tldraw is pinned (decision 379)`);
    }
    const target = path.join(root, 'public', 'canvas-assets', version);
    fs.rmSync(path.join(root, 'public', 'canvas-assets'), { recursive: true, force: true });
    const files = assetFiles(assetsDir);
    for (const rel of files) {
        fs.mkdirSync(path.dirname(path.join(target, rel)), { recursive: true });
        fs.copyFileSync(path.join(assetsDir, rel), path.join(target, rel));
    }
    return { version, target, files };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { target, files } = copyCanvasAssets();
    console.log(`canvas-assets: ${files.length} files into ${path.relative(ROOT, target)}`);
}
