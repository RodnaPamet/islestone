'use client';

/**
 * The canvas editor: the one file that loads tldraw (sub-phase 4.2a; ADR
 * 0016; `docs/canvas.md`; `docs/porting/maps/4.2.md`, "The dynamic import
 * and the bundle"). `tests/guards/canvas-editor-single-seam.test.ts` holds
 * that nothing else imports `tldraw`, `@tldraw/*` or tldraw's stylesheet, and
 * that this file is reached only through `next/dynamic` (`CanvasBody.tsx`).
 *
 * Since 4.2b the editor's store is bound to the canvas's collaboration
 * document (`bindCanvas`, `src/lib/canvas/yjs-binding.ts`) when it mounts:
 * the person's own changes go to the document, everyone else's come back
 * through `mergeRemoteChanges`, and the editor is read-only while the binding
 * says so (the connection's access, another tldraw schema). It also holds:
 *
 *   - One page (`maxPages: 1`), the tools a whiteboard keeps (decision 388:
 *     select, hand, text, sticky, shapes, frame, connector, freehand, line,
 *     eraser) and no media, embed or group actions (inflect-compliance's
 *     `REMOVED_ACTIONS`). No image or video file type is accepted.
 *   - The external content and asset handlers for files, embeds and SVG
 *     text are removed (decision 382), so nothing pasted or dropped fetches
 *     another origin (tldraw's default URL handler fetches the page to make a
 *     bookmark). A pasted or dropped URL becomes a text shape holding it,
 *     linked when it passes the canvas's link rule, and nothing is fetched.
 *   - Rich text in shapes is tldraw's Tiptap restricted to what the canvas
 *     schema holds (paragraphs, hard breaks, bullet and ordered lists three
 *     deep, bold, italic, code, highlight, links): the starter kit's headings
 *     and strike are off, Tab goes no deeper than three lists, and the
 *     link extension takes only 4.1's link rule (`isAllowedPageUri`).
 *   - Presence (decision 390): this client's pointer and selection go into the
 *     awareness (`canvas`, at most ten times a second), and every other
 *     client's become tldraw `instance_presence` records on this client only,
 *     put with `mergeRemoteChanges` and never written to the document.
 *   - The `preview` variant (decision 391; inflect's `ProposedProcessMapCanvas`
 *     at 5528464, its fit-to-content pattern): no interface, read-only, the
 *     camera fitted to the content once it is there; the canvas page shows it
 *     under the `md` width.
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
 * and `ProposedProcessMapCanvas.tsx` at 5528464, BUSL-1.1; PROVENANCE.md):
 * the options, the tool and action overrides, the toolbar, the empty
 * accepted file types and the preview's fit are inflect's, changed to a
 * whiteboard's tool set; the process-map seeding, shapes, drill scope and
 * palette are not taken.
 */
import 'tldraw/tldraw.css';
import './canvas-editor.css';

import type { HocuspocusProvider } from '@hocuspocus/provider';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import {
    ArrowToolbarItem,
    atom,
    DefaultToolbar,
    defaultAddFontsFromNode,
    DrawToolbarItem,
    type Editor,
    EllipseToolbarItem,
    EraserToolbarItem,
    FrameToolbarItem,
    HandToolbarItem,
    InstancePresenceRecordType,
    KeyboardShiftEnterTweakExtension,
    LineToolbarItem,
    NoteToolbarItem,
    react,
    RectangleToolbarItem,
    SelectToolbarItem,
    TextToolbarItem,
    tipTapDefaultExtensions,
    type TLComponents,
    type TLInstancePresence,
    Tldraw,
    type TLTextOptions,
    type TLUiAssetUrlOverrides,
    type TLUiOverrides,
    type TLUserPreferences,
    toRichText,
    useTldrawUser,
} from 'tldraw';
import type * as Y from 'yjs';

import { getAssetUrls } from '@tldraw/assets/selfHosted';

import { CANVAS_ASSET_BASE, TLDRAW_VERSION } from '@/lib/canvas/assets';
import { CANVAS_LIST_DEPTH, isAllowedCanvasUrl } from '@/lib/canvas/schema';
import { bindCanvas, type CanvasBinding, type CanvasBindingStatus, type CanvasStoreLike } from '@/lib/canvas/yjs-binding';
import { CANVAS_PRESENCE_SELECTED_MAX, canvasPeers } from '@/lib/collab/presence';
import { isAllowedPageUri } from '@/lib/pages/link-uri';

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
 * Lists nest at most `CANVAS_LIST_DEPTH` deep (decision 505): Tab in a list
 * item already that deep does nothing, so the editor never makes a list the
 * schema would refuse (a deeper one pasted in is refused by the binding and
 * counted among the changes not kept). An extension of tldraw's own Tiptap 2
 * (made from one it exports, so no second Tiptap is loaded), ahead of the
 * list item's own Tab.
 */
type TiptapLike = { state: { selection: { $from: { depth: number; node(depth: number): { type: { name: string } } } } } };
const LIST_DEPTH_GUARD = (KeyboardShiftEnterTweakExtension as unknown as { extend(config: Record<string, unknown>): unknown }).extend({
    name: 'canvasListDepth',
    priority: 1000,
    addKeyboardShortcuts(this: { editor: TiptapLike }) {
        return {
            Tab: () => {
                const { $from } = this.editor.state.selection;
                let lists = 0;
                for (let d = $from.depth; d > 0; d--) {
                    const name = $from.node(d).type.name;
                    if (name === 'bulletList' || name === 'orderedList') lists++;
                }
                return lists >= CANVAS_LIST_DEPTH;
            },
        };
    },
});

/**
 * tldraw's Tiptap, restricted to the canvas schema's rich text: no headings
 * or strike (the rest of the starter kit's blocks are already off in
 * tldraw), lists kept to three deep by `LIST_DEPTH_GUARD`, and links only
 * where 4.1's rule allows them. Tiptap 2's `configure` merges these options
 * with tldraw's own.
 */
type Configurable = { name: string; configure(options: Record<string, unknown>): unknown };
const TEXT_OPTIONS: TLTextOptions = {
    addFontsFromNode: defaultAddFontsFromNode,
    tipTapConfig: {
        extensions: tipTapDefaultExtensions.map((extension) => {
            const ext = extension as unknown as Configurable;
            if (ext.name === 'starterKit') return ext.configure({ heading: false, strike: false });
            if (ext.name === 'link') {
                return ext.configure({ isAllowedUri: (url: string) => isAllowedPageUri(url), shouldAutoLink: (url: string) => isAllowedPageUri(url) });
            }
            return extension;
        }).concat(LIST_DEPTH_GUARD) as typeof tipTapDefaultExtensions,
    },
};

/**
 * Remove the handlers through which pasted or dropped content would reach
 * another origin (`null` unregisters a handler: the content is ignored), and
 * make a URL a text shape that holds it, linked when the canvas's link rule
 * allows it. Nothing is fetched.
 */
function closeExternalContent(editor: Editor): void {
    editor.registerExternalAssetHandler('url', null);
    editor.registerExternalAssetHandler('file', null);
    editor.registerExternalContentHandler('files', null);
    editor.registerExternalContentHandler('file-replace', null);
    editor.registerExternalContentHandler('embed', null);
    editor.registerExternalContentHandler('svg-text', null);
    editor.registerExternalContentHandler('url', async ({ point, url }) => {
        const at = point ?? editor.getViewportPageBounds().center;
        const text = url.slice(0, 2_000);
        const richText = isAllowedCanvasUrl(text)
            ? { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text, marks: [{ type: 'link', attrs: { href: text } }] }] }] }
            : toRichText(text);
        editor.createShape({ type: 'text', x: at.x, y: at.y, props: { richText: richText as ReturnType<typeof toRichText> } });
    });
}

/** Fit the content in view (the preview's camera); a container with no size yet is tried on the next frame. */
function fitToContent(editor: Editor): void {
    try {
        editor.zoomToFit({ force: true });
    } catch {
        // Nothing to fit to yet.
    }
}

/** This client's pointer and selection into the awareness, at most ten times a second (decision 390). */
function shareOwnPresence(editor: Editor, provider: HocuspocusProvider): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const send = () => {
        timer = null;
        const point = editor.inputs.currentPagePoint;
        provider.setAwarenessField('canvas', {
            cursor: Number.isFinite(point.x) && Number.isFinite(point.y) ? { x: point.x, y: point.y } : null,
            selected: editor.getSelectedShapeIds().slice(0, CANVAS_PRESENCE_SELECTED_MAX),
        });
    };
    const schedule = () => {
        timer ??= setTimeout(send, 100);
    };
    const onEvent = (info: { type: string }) => {
        if (info.type === 'pointer') schedule();
    };
    editor.on('event', onEvent);
    const stopSelection = react('canvas selection', () => {
        editor.getSelectedShapeIds();
        schedule();
    });
    return () => {
        editor.off('event', onEvent);
        stopSelection();
        if (timer) clearTimeout(timer);
        provider.setAwarenessField('canvas', null);
    };
}

/** Everyone else's pointer and selection as presence records on this client only (decision 390). */
function showPeers(editor: Editor, provider: HocuspocusProvider): () => void {
    const awareness = provider.awareness;
    if (!awareness) return () => undefined;
    const shown = new Set<TLInstancePresence['id']>();
    const lastCursor = new Map<number, { x: number; y: number }>();
    const read = () => {
        const peers = canvasPeers(awareness.getStates() as Map<number, Record<string, unknown>>, awareness.clientID);
        const next: TLInstancePresence[] = [];
        for (const peer of peers) {
            if (peer.canvas.cursor) lastCursor.set(peer.clientId, peer.canvas.cursor);
            const cursor = lastCursor.get(peer.clientId);
            if (!cursor) continue;
            next.push(
                InstancePresenceRecordType.create({
                    id: InstancePresenceRecordType.createId(`canvas-${peer.clientId}`),
                    userId: peer.user.id,
                    userName: peer.user.name,
                    color: peer.user.color,
                    currentPageId: editor.getCurrentPageId(),
                    cursor: { x: cursor.x, y: cursor.y, type: 'default', rotation: 0 },
                    selectedShapeIds: peer.canvas.selected as TLInstancePresence['selectedShapeIds'],
                    // An idle person's cursor fades as tldraw fades an inactive one.
                    lastActivityTimestamp: peer.idle ? 0 : Date.now(),
                }),
            );
        }
        const ids = new Set(next.map((r) => r.id));
        const gone = [...shown].filter((id) => !ids.has(id));
        editor.store.mergeRemoteChanges(() => {
            if (gone.length > 0) editor.store.remove(gone);
            if (next.length > 0) editor.store.put(next);
        });
        shown.clear();
        for (const id of ids) shown.add(id);
    };
    awareness.on('change', read);
    read();
    return () => {
        awareness.off('change', read);
        if (shown.size > 0) editor.store.mergeRemoteChanges(() => editor.store.remove([...shown]));
    };
}

export interface CanvasEditorProps {
    /** Islestone's theme; tldraw's colour scheme follows it. */
    theme: 'light' | 'dark';
    /** The canvas's collaboration document, already synced (`usePageCollaboration`). */
    doc: Y.Doc;
    /** Its provider: the awareness carries presence. */
    provider: HocuspocusProvider;
    /** The person, so tldraw leaves their own other tabs out of the collaborators. */
    userId: string;
    /** May the person change the canvas now (their access, the connection, the width)? */
    editable: boolean;
    /** `editor`: the full editor; `preview`: no interface, read-only, fitted to the content (decision 391). */
    variant: 'editor' | 'preview';
    onStatus: (status: CanvasBindingStatus) => void;
}

export default function CanvasEditor({ theme, doc, provider, userId, editable, variant, onStatus }: CanvasEditorProps) {
    const preferences = useMemo(
        () => atom<TLUserPreferences>('canvas user', { id: userId, locale: 'en', colorScheme: theme }),
        [theme, userId],
    );
    // A stable setter: `useTldrawUser` memoises on it, and a new user on every
    // render (each binding status re-renders the body) would remount the editor.
    const setPreferences = useCallback((next: TLUserPreferences) => preferences.set(next), [preferences]);
    const user = useTldrawUser({ userPreferences: preferences, setUserPreferences: setPreferences });
    const editorRef = useRef<Editor | null>(null);
    const bindingRef = useRef<CanvasBinding | null>(null);
    const editableRef = useRef(editable);
    const onStatusRef = useRef(onStatus);
    useLayoutEffect(() => {
        editableRef.current = editable;
        onStatusRef.current = onStatus;
    });

    // The person's access changed: the binding and the editor follow it.
    useEffect(() => {
        bindingRef.current?.setEditable(editable);
        const editor = editorRef.current;
        if (editor) editor.updateInstanceState({ isReadonly: bindingRef.current?.status().mode !== 'editing' });
    }, [editable]);

    return (
        <div className="isl-canvas h-full w-full" data-tldraw-version={TLDRAW_VERSION} data-variant={variant}>
            <Tldraw
                user={user}
                options={TLDRAW_OPTIONS}
                overrides={TLDRAW_OVERRIDES}
                components={TLDRAW_COMPONENTS}
                assetUrls={ASSET_URLS}
                textOptions={TEXT_OPTIONS}
                acceptedImageMimeTypes={NO_FILE_TYPES}
                acceptedVideoMimeTypes={NO_FILE_TYPES}
                hideUi={variant === 'preview'}
                onMount={(editor) => {
                    editorRef.current = editor;
                    closeExternalContent(editor);
                    editor.updateInstanceState({ isReadonly: true });
                    const binding = bindCanvas({
                        doc,
                        store: editor.store as unknown as CanvasStoreLike,
                        editable: editableRef.current,
                        onStatus: (status) => {
                            editor.updateInstanceState({ isReadonly: status.mode !== 'editing' });
                            onStatusRef.current(status);
                        },
                    });
                    bindingRef.current = binding;
                    editor.updateInstanceState({ isReadonly: binding.status().mode !== 'editing' });
                    const stopOwn = variant === 'editor' ? shareOwnPresence(editor, provider) : () => undefined;
                    const stopPeers = showPeers(editor, provider);
                    if (variant === 'preview') {
                        fitToContent(editor);
                        if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(() => fitToContent(editor));
                    }
                    return () => {
                        stopOwn();
                        stopPeers();
                        binding.destroy();
                        bindingRef.current = null;
                        editorRef.current = null;
                    };
                }}
            />
        </div>
    );
}
