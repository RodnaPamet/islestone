'use client';

/**
 * The canvas editor: the one file that loads tldraw (sub-phase 4.2a; ADR
 * 0016; `docs/canvas.md`; `docs/porting/maps/4.2.md`, "The dynamic import
 * and the bundle"). `tests/guards/canvas-editor-single-seam.test.ts` holds
 * that nothing else imports `tldraw`, `@tldraw/*` or tldraw's stylesheet, and
 * that this file is reached only through `next/dynamic` (`CanvasBody.tsx`).
 *
 * In 4.2a a canvas opens EMPTY and READ-ONLY: there is no binding to the
 * collaboration server yet (4.2b), so the editor gets a fresh in-memory store
 * and is made read-only when it mounts. What it already holds, because 4.2b
 * builds on it:
 *
 *   - One page (`maxPages: 1`), the tools a whiteboard keeps (decision 388:
 *     select, hand, text, sticky, shapes, frame, connector, freehand, line,
 *     eraser) and no media, embed or group actions (inflect-compliance's
 *     `REMOVED_ACTIONS`). No image or video file type is accepted.
 *   - The external content and asset handlers for URLs, files, embeds and SVG
 *     text are removed (decision 382), so nothing pasted or dropped fetches
 *     another origin (tldraw's default URL handler fetches the page to make a
 *     bookmark). 4.2b turns a URL into a text shape with a link.
 *   - Assets are self-hosted (decision 382): icons and translations from
 *     `/canvas-assets/3.15.6/` (`scripts/canvas-assets.mjs` copies them from
 *     `@tldraw/assets` at build); no font file is shipped or fetched: the four
 *     font slots map to Islestone's stacks in `canvas-editor.css`, and the
 *     font URLs to an empty `data:` URL that never leaves the browser.
 *   - The person's tldraw preferences live in memory for the session
 *     (`useTldrawUser`): nothing is written to localStorage, the locale is
 *     English (Islestone is English-only, and no other translation file is
 *     fetched) and the colour scheme follows Islestone's theme.
 *   - No `persistenceKey` (nothing in IndexedDB) and NO `licenseKey`. The
 *     watermark is tldraw's, rendered as tldraw renders it (ADR 0001 D3,
 *     decision 385): nothing here or in `canvas-editor.css` names, covers,
 *     clips or restyles it, and nothing of Islestone's sits over the canvas's
 *     bottom-right corner. The tracking request tldraw's `LicenseManager`
 *     makes is refused by the Content-Security-Policy's `connect-src`
 *     (decision 383), not by anything in this file.
 *
 * Adapted from inflect-compliance (`src/components/processes/TldrawProcessCanvas.tsx`
 * at 5528464, BUSL-1.1; PROVENANCE.md): the options, the tool and action
 * overrides, the toolbar and the empty accepted file types are inflect's,
 * changed to a whiteboard's tool set; the process-map seeding, shapes, drill
 * scope and palette are not taken.
 */
import 'tldraw/tldraw.css';
import './canvas-editor.css';

import { useMemo } from 'react';
import {
    ArrowToolbarItem,
    atom,
    DefaultToolbar,
    DrawToolbarItem,
    type Editor,
    EllipseToolbarItem,
    EraserToolbarItem,
    FrameToolbarItem,
    HandToolbarItem,
    LineToolbarItem,
    NoteToolbarItem,
    RectangleToolbarItem,
    SelectToolbarItem,
    TextToolbarItem,
    type TLComponents,
    Tldraw,
    type TLUiAssetUrlOverrides,
    type TLUiOverrides,
    type TLUserPreferences,
    useTldrawUser,
} from 'tldraw';

import { getAssetUrls } from '@tldraw/assets/selfHosted';

import { CANVAS_ASSET_BASE, TLDRAW_VERSION } from '@/lib/canvas/assets';

/** Module scope: a new object each render would be a new editor option on every pass. */
const TLDRAW_OPTIONS = { maxPages: 1 } as const;
const NO_FILE_TYPES: readonly string[] = [];
/** The whiteboard's tools (decision 388); everything else is deleted, shortcuts included. */
const KEPT_TOOLS = new Set(['select', 'hand', 'text', 'note', 'geo', 'frame', 'arrow', 'draw', 'line', 'eraser']);
/** No media or embeds (images wait for 4.4's upload path) and no tldraw groups. */
const REMOVED_ACTIONS = ['insert-media', 'insert-embed', 'group', 'ungroup'];
const TLDRAW_OVERRIDES: TLUiOverrides = {
    tools(_editor, tools) {
        for (const id of Object.keys(tools)) {
            if (!KEPT_TOOLS.has(id)) delete tools[id];
        }
        return tools;
    },
    actions(_editor, actions) {
        for (const id of REMOVED_ACTIONS) delete actions[id];
        return actions;
    },
};
function CanvasToolbar() {
    return (
        <DefaultToolbar>
            <SelectToolbarItem />
            <HandToolbarItem />
            <TextToolbarItem />
            <NoteToolbarItem />
            <RectangleToolbarItem />
            <EllipseToolbarItem />
            <FrameToolbarItem />
            <ArrowToolbarItem />
            <DrawToolbarItem />
            <LineToolbarItem />
            <EraserToolbarItem />
        </DefaultToolbar>
    );
}
const TLDRAW_COMPONENTS: TLComponents = { Toolbar: CanvasToolbar };

/** An empty `data:` URL: a font slot that never reaches the network (decision 382). */
const NO_FONT = 'data:,';
const FONT_SLOTS = [
    'tldraw_mono', 'tldraw_mono_bold', 'tldraw_mono_italic', 'tldraw_mono_italic_bold',
    'tldraw_sans', 'tldraw_sans_bold', 'tldraw_sans_italic', 'tldraw_sans_italic_bold',
    'tldraw_serif', 'tldraw_serif_bold', 'tldraw_serif_italic', 'tldraw_serif_italic_bold',
    'tldraw_draw', 'tldraw_draw_bold', 'tldraw_draw_italic', 'tldraw_draw_italic_bold',
] as const;
/**
 * The self-hosted assets: `@tldraw/assets`' own URL list, rebased on
 * `CANVAS_ASSET_BASE` (every icon is a fragment of one merged sprite; the
 * translations are its JSON files), with the font slots emptied. Embed icons
 * are listed but never requested (no embeds) and not copied.
 */
const ASSET_URLS: TLUiAssetUrlOverrides = {
    ...getAssetUrls({ baseUrl: CANVAS_ASSET_BASE }),
    fonts: Object.fromEntries(FONT_SLOTS.map((slot) => [slot, NO_FONT])),
};

/**
 * Remove the handlers through which pasted or dropped content would reach
 * another origin. `null` unregisters a handler: the content is ignored.
 */
function closeExternalContent(editor: Editor): void {
    editor.registerExternalAssetHandler('url', null);
    editor.registerExternalAssetHandler('file', null);
    editor.registerExternalContentHandler('url', null);
    editor.registerExternalContentHandler('files', null);
    editor.registerExternalContentHandler('file-replace', null);
    editor.registerExternalContentHandler('embed', null);
    editor.registerExternalContentHandler('svg-text', null);
}

export interface CanvasEditorProps {
    /** Islestone's theme; tldraw's colour scheme follows it. */
    theme: 'light' | 'dark';
    /** Always true in 4.2a: there is nothing to save to until 4.2b's binding. */
    readOnly: true;
}

export default function CanvasEditor({ theme, readOnly }: CanvasEditorProps) {
    const preferences = useMemo(
        () => atom<TLUserPreferences>('canvas user', { id: 'canvas-viewer', locale: 'en', colorScheme: theme }),
        [theme],
    );
    const user = useTldrawUser({ userPreferences: preferences, setUserPreferences: (next) => preferences.set(next) });
    return (
        <div className="isl-canvas h-full w-full" data-tldraw-version={TLDRAW_VERSION}>
            <Tldraw
                user={user}
                options={TLDRAW_OPTIONS}
                overrides={TLDRAW_OVERRIDES}
                components={TLDRAW_COMPONENTS}
                assetUrls={ASSET_URLS}
                acceptedImageMimeTypes={NO_FILE_TYPES}
                acceptedVideoMimeTypes={NO_FILE_TYPES}
                onMount={(editor) => {
                    closeExternalContent(editor);
                    if (readOnly) editor.updateInstanceState({ isReadonly: true });
                }}
            />
        </div>
    );
}
