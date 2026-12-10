/**
 * Where the canvas's tldraw assets are served from (sub-phase 4.2a; decision
 * 382; `docs/canvas.md`, "Assets and fonts"). Client-safe.
 *
 * `scripts/canvas-assets.mjs` copies the icon sprite and the translations of
 * the installed `@tldraw/assets` into `public/canvas-assets/<version>/` before
 * `next dev` and `next build`; the app serves them from its own origin, so the
 * editor fetches nothing from tldraw's CDN. The version is in the path, so a
 * tldraw upgrade (a reviewed pull request, decision 379) never serves stale
 * assets from a cache; `tests/unit/canvas/canvas-assets.test.ts` holds this
 * constant to the installed version.
 *
 * Written fresh for Islestone.
 */

/** The tldraw version Islestone pins (decision 379) and its assets were copied from. */
export const TLDRAW_VERSION = '3.15.6';

/** The path the copied assets are served under, on the app's own origin. */
export const CANVAS_ASSET_BASE = `/canvas-assets/${TLDRAW_VERSION}`;
