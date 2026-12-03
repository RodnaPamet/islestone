/**
 * The canvas's self-hosted tldraw assets (sub-phase 4.2a; decision 382;
 * `scripts/canvas-assets.mjs`, `src/lib/canvas/assets.ts`): the icon sprite
 * and the translations are copied from the installed `@tldraw/assets` into
 * `public/canvas-assets/<version>/`, no font file is, and a version that
 * disagrees with the one the app serves under is refused.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CANVAS_ASSET_BASE, TLDRAW_VERSION } from '@/lib/canvas/assets';

import { assetFiles, copyCanvasAssets, declaredVersion } from '../../../scripts/canvas-assets.mjs';
import { REPO_ROOT } from '../../helpers/git-files';

/** A throwaway repository root holding what the script reads. */
function fakeRoot(installed: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-assets-'));
    fs.mkdirSync(path.join(root, 'src/lib/canvas'), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'src/lib/canvas/assets.ts'), path.join(root, 'src/lib/canvas/assets.ts'));
    const pkg = path.join(root, 'node_modules/@tldraw/assets');
    for (const dir of ['icons/icon', 'translations', 'fonts', 'embed-icons']) fs.mkdirSync(path.join(pkg, dir), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@tldraw/assets', version: installed }));
    fs.writeFileSync(path.join(pkg, 'icons/icon/0_merged.svg'), '<svg/>');
    fs.writeFileSync(path.join(pkg, 'icons/icon/align-left.svg'), '<svg/>');
    fs.writeFileSync(path.join(pkg, 'translations/en.json'), '{}');
    fs.writeFileSync(path.join(pkg, 'translations/main.json'), '{}');
    fs.writeFileSync(path.join(pkg, 'fonts/IBMPlexSans-Medium.woff2'), 'font');
    fs.writeFileSync(path.join(pkg, 'embed-icons/figma.png'), 'png');
    return root;
}

describe('the canvas assets', () => {
    it('serve under a path that names the pinned version', () => {
        expect(CANVAS_ASSET_BASE).toBe(`/canvas-assets/${TLDRAW_VERSION}`);
        expect(declaredVersion(REPO_ROOT)).toBe(TLDRAW_VERSION);
    });

    it('copy the sprite and the translations and no font or embed icon', () => {
        const root = fakeRoot(TLDRAW_VERSION);
        try {
            const { files, target } = copyCanvasAssets(root);
            expect(files).toEqual(['icons/icon/0_merged.svg', 'translations/en.json', 'translations/main.json']);
            expect(target).toBe(path.join(root, 'public/canvas-assets', TLDRAW_VERSION));
            const copied = (dir: string): string[] =>
                fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? copied(path.join(dir, e.name)) : [path.relative(target, path.join(dir, e.name))]));
            expect(copied(target).sort()).toEqual(files);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('refuse an installed version other than the served one', () => {
        const root = fakeRoot('3.15.7');
        try {
            expect(() => copyCanvasAssets(root)).toThrow(/3\.15\.7 is installed but src\/lib\/canvas\/assets\.ts names 3\.15\.6/);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('lists what the real package holds', () => {
        const files = assetFiles(path.join(REPO_ROOT, 'node_modules/@tldraw/assets'));
        expect(files[0]).toBe('icons/icon/0_merged.svg');
        expect(files).toContain('translations/en.json');
        expect(files.some((f) => f.includes('font') || f.endsWith('.woff2'))).toBe(false);
    });
});
