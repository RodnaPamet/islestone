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
 * Since 4.2c the editor also holds work item shapes (decisions 392 to 394;
 * `docs/canvas.md`, "Work items on the canvas"): `WorkItemShapeUtil` (a box
 * whose props are an item id and a size, validated by the canvas schema's
 * own `WORK_ITEM_SHAPE_PROPS`) renders `WorkItemCard` (`CanvasItems.tsx`,
 * the item as this reader may see it now, or "No access"); the item ids the
 * canvas holds and the selection are read reactively for the refs read and
 * the bar ("Add work item", "Create work items", "Make it a dependency");
 * a pasted key, and an item URL pasted or dropped (a list row's key link
 * dragged from another window), become item shapes; and the shapes "Create
 * work items" turned into items are replaced, in one editor batch, by item
 * shapes at their place and size, their connectors rebound. Every one of
 * these is the person's own edit in their session, through the binding.
 *
 * Since 4.2d (decisions 381, 384 and 395; `docs/canvas.md`, "Tidy up",
 * "Export" and "Versions"): the canvas's own tools (`CanvasTools.tsx`) ask
 * for "Tidy up" (`auto-layout-host.ts` and dagre, loaded on demand, the
 * shapes moved in one editor batch) and PNG or SVG export
 * (`export/canvas-export.ts`, loaded on demand); a work item shape exports
 * as a card drawn in SVG with the key and title this reader sees
 * (`WorkItemShapeUtil.toSvg`, never the HTML card, whose providers an
 * export's render does not have); and the versions view mounts the preview
 * over a version's records with no provider (no presence) and, comparing,
 * an outline round each added, moved or changed shape (`overlay`, drawn on
 * the canvas by `OnTheCanvas`).
 *
 * Since 4.6a (decisions 401, 411 and 412; `docs/electrical.md`) a canvas
 * has a kind (`canvasKind`): a whiteboard keeps the tools above; an
 * electrical design keeps select, hand, text, frame and the eraser, and
 * takes no image. The binding admits only the records the kind holds. Every
 * shape stays registered whatever the kind (decision 411), so any canvas
 * renders anywhere: the work item shape, and the electrical symbol, the
 * conductor and its terminal binding and the conductor tool
 * (`electrical/electrical-tldraw.tsx`, built here on tldraw's runtime). An
 * electrical design canvas whose workspace has the "Electrical design"
 * setting on (`electrical`, asked on the server) shows the side panel
 * (`electrical/ElectricalPanel.tsx`: the palette and the inspector) beside
 * the canvas, never over it; a new one asked for the "Solar single-line
 * diagram" draws it as the person's own edit when it opens empty. Since 4.6b
 * the inspector offers the workspace's equipment library (decision 413):
 * picking an entry copies its values onto the symbol as the person's edit.
 * Since 4.6d (decisions 408 and 409) it also holds the title block, the
 * side panel's Tables view (the string table and the bill of materials,
 * computed with the checks on every change) and a symbol's link to a work
 * item: "Create work items" takes selected symbols (their items linked to
 * them, in one editor batch), a string's row (linked to its symbol) and a
 * bill of materials line (its item placed as an item shape), each through
 * 4.2c's route; the canvas's item ids for the refs read and the room count
 * the linked symbols with the item shapes.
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
import { useTranslations } from 'next-intl';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
    ArrowToolbarItem,
    AssetRecordType,
    AssetToolbarItem,
    atom,
    BaseBoxShapeUtil,
    BindingUtil,
    createBindingId,
    createShapeId,
    DefaultToolbar,
    defaultHandleExternalTextContent,
    defaultAddFontsFromNode,
    DrawToolbarItem,
    type Editor,
    EllipseToolbarItem,
    EraserToolbarItem,
    FrameToolbarItem,
    HandToolbarItem,
    HTMLContainer,
    InstancePresenceRecordType,
    KeyboardShiftEnterTweakExtension,
    LineToolbarItem,
    NoteToolbarItem,
    Polyline2d,
    react,
    Rectangle2d,
    RectangleToolbarItem,
    SelectToolbarItem,
    ShapeUtil,
    StateNode,
    SVGContainer,
    TextToolbarItem,
    tipTapDefaultExtensions,
    type TLAssetStore,
    type TLBaseShape,
    type TLBindingUpdate,
    type TLComponents,
    type TLInstancePresence,
    type TLShape,
    type TLShapeId,
    type TLShapePartial,
    Tldraw,
    type TLTextOptions,
    type TLUiAssetUrlOverrides,
    type TLUiOverrides,
    type TLUserPreferences,
    toRichText,
    useEditor,
    useTldrawUser,
    useValue,
    Vec,
    type VecLike,
} from 'tldraw';
import type * as Y from 'yjs';

import { getAssetUrls } from '@tldraw/assets/selfHosted';

import { useToast } from '@/components/ui/hooks';
import { useCanvasItemResolver, useCanvasItemWrites, type CanvasCreatedItem } from '@/components/work-items/data/use-canvas-items';
import { WorkConfigProvider } from '@/components/work-items/data/use-work-config';
import { AddDependencyDialog } from '@/components/work-items/timeline/TimelineDependencies';
import { ApiClientError } from '@/lib/data/api-client';
import { waitForEmbeddedImage } from '@/components/pages/use-page-attachments';
import { uploadEmbeddedImage } from '@/components/work-items/data/upload-embedded-image';
import { refusalOf } from '@/components/work-items/data/use-uploads';
import { CANVAS_ASSET_BASE, TLDRAW_VERSION } from '@/lib/canvas/assets';
import { pageFileReadPath } from '@/lib/files/attachments';
import type { DiffClass } from '@/lib/canvas/diff';
import {
    CANVAS_ATTACHMENT_ID_PATTERN,
    CANVAS_IMAGE_CONTENT_TYPES,
    CANVAS_LIMITS,
    CANVAS_LIST_DEPTH,
    CANVAS_STORE_SRC_PREFIX,
    IMAGE_SHAPE_TYPE,
    type CanvasRichText,
    isAllowedCanvasUrl,
    richTextPlainText,
    WORK_ITEM_SHAPE_PROPS,
    WORK_ITEM_SHAPE_SIZE,
    WORK_ITEM_SHAPE_TYPE,
    type WorkItemShapeProps,
} from '@/lib/canvas/schema';
import {
    type CanvasAffordances,
    type ConvertibleBinding,
    type ConvertibleShape,
    connectorItems,
    gridPlacement,
    isConvertibleShapeType,
    itemShapeRoom,
    pastedItem,
    type PastedItem,
    planConversion,
    proposedTitle,
} from '@/lib/canvas/work-items';
import { bindCanvas, type CanvasBinding, type CanvasBindingStatus, type CanvasStoreLike } from '@/lib/canvas/yjs-binding';
import type { CanvasKind } from '@/lib/canvas/kind';
import {
    canvasScaleOf,
    CONDUCTOR_SHAPE_TYPE,
    defaultElectricalProps,
    defaultTitleBlockProps,
    ELECTRICAL_SHAPE_TYPE,
    electricalSize,
    TITLE_BLOCK_FIELDS,
    TITLE_BLOCK_SHAPE_TYPE,
    TITLE_BLOCK_SIZE,
    type BillOfMaterialsSettings,
    type ElectricalShapeProps,
    type ElectricalSymbolId,
    type CanvasScale,
    type LineStyle,
    type TitleBlockField,
} from '@/lib/electrical/spec';
import { ARRAY_LAYOUT_SHAPE_TYPE, type ArrayLayoutShapeProps } from '@/lib/electrical/array-layout-spec';
import { assignModules, changeArrayLayout, defaultArrayLayoutProps, rescaleArrayLayout, scaleFromLine, type ArrayLayoutChange } from '@/lib/electrical/layout';
import type { ElectricalTables as ElectricalTablesData } from '@/lib/electrical/tables';
import { solarStarter } from '@/lib/electrical/starter';
import type { CanvasStarter } from '@/lib/pages/types';
import { CANVAS_PRESENCE_SELECTED_MAX, canvasPeers } from '@/lib/collab/presence';
import { isAllowedPageUri } from '@/lib/pages/link-uri';
import { useTenantApiUrl, useTenantContext } from '@/lib/tenant-context-provider';
import type { WorkItemViewConfig } from '@/lib/work-items/types';

import { CanvasTools, type TidyUpDirection } from './CanvasTools';
import {
    CONDUCTOR_TOOL_ID,
    createElectricalTldraw,
    MEASURE_TOOL_ID,
    type ArrayLayoutShape,
    type ConductorShape,
    type ElectricalShape,
    type MeasuredLine,
    type TitleBlockShape,
} from './electrical/electrical-tldraw';
import { ElectricalPanel, type ElectricalPropsChange, type ElectricalSelection } from './electrical/ElectricalPanel';
import type { ElectricalItemRow } from './electrical/ElectricalTables';
import { watchElectricalChecks, writeCanvasScale, writeConductorMargin, writeDesignBasis, writeLineStyle, type LayoutStringOption } from './electrical/electrical-checks-editor';
import { LinkWorkItemDialog } from './electrical/LinkedItem';
import { symbolItemTitle, type ElectricalTranslator } from './electrical/table-words';
import { warnedShapes, type ElectricalChecksReport } from '@/lib/electrical/checks/run';
import type { DesignBasis, DesignBasisFieldName } from '@/lib/electrical/spec';
import type { CanvasExportFormat, CanvasExportTheme } from './export/canvas-export';
import {
    AddWorkItemDialog,
    CanvasItemsBar,
    CanvasItemsProvider,
    type CanvasItemsSelection,
    CreateWorkItemsDialog,
    useCanvasItemRefs,
    WorkItemCard,
} from './CanvasItems';

/** Module scope: a new object each render would be a new editor option on every pass. */
const TLDRAW_OPTIONS = { maxPages: 1 } as const;
const NO_FILE_TYPES: readonly string[] = [];
/**
 * The tools each canvas kind keeps (decision 388 for a whiteboard; decision
 * 401 for an electrical design, whose conductor tool the side panel selects);
 * everything else is deleted, shortcuts included.
 */
const KEPT_TOOLS: Record<CanvasKind, ReadonlySet<string>> = {
    whiteboard: new Set(['select', 'hand', 'text', 'note', 'geo', 'frame', 'arrow', 'draw', 'line', 'eraser', 'asset']),
    electricalDesign: new Set(['select', 'hand', 'text', 'frame', 'eraser']),
};
/**
 * No embeds and no tldraw groups. "Insert media" stays since 4.4c: it opens
 * a file picker for the accepted image types (none where the person may not
 * attach) and hands the files to the canvas's own handler, which uploads
 * them as the page's embedded attachments. Video is never accepted.
 */
const REMOVED_ACTIONS = ['insert-embed', 'group', 'ungroup'];
/** Whether this canvas takes images from the person now (asked on the server, and the canvas editable). */
const CanvasImagesContext = createContext(false);
const IMAGE_FILE_TYPES: readonly string[] = [...CANVAS_IMAGE_CONTENT_TYPES];
const TAKEN_IMAGE_TYPES = new Set<string>(CANVAS_IMAGE_CONTENT_TYPES);
/** A placed image is at most this wide or tall on the canvas; the picture keeps its proportions. */
const IMAGE_PLACED_MAX = 800;
function overridesFor(kind: CanvasKind): TLUiOverrides {
    return {
        tools(_editor, tools) {
            for (const id of Object.keys(tools)) {
                if (!KEPT_TOOLS[kind].has(id)) delete tools[id];
            }
            return tools;
        },
        actions(_editor, actions) {
            for (const id of REMOVED_ACTIONS) delete actions[id];
            return actions;
        },
    };
}
const TLDRAW_OVERRIDES: Record<CanvasKind, TLUiOverrides> = { whiteboard: overridesFor('whiteboard'), electricalDesign: overridesFor('electricalDesign') };
/** The canvas's kind, for the toolbar (module scope holds the components). */
const CanvasKindContext = createContext<CanvasKind>('whiteboard');
function CanvasToolbar() {
    const images = useContext(CanvasImagesContext);
    const kind = useContext(CanvasKindContext);
    if (kind === 'electricalDesign') {
        return (
            <DefaultToolbar>
                <SelectToolbarItem />
                <HandToolbarItem />
                <TextToolbarItem />
                <FrameToolbarItem />
                <EraserToolbarItem />
            </DefaultToolbar>
        );
    }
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
            {images && <AssetToolbarItem />}
            <EraserToolbarItem />
        </DefaultToolbar>
    );
}
/**
 * A compare's outlines (4.2d): the class of each shape the newer version
 * added, moved or changed, read by `DiffOutlines` on the canvas. Module scope
 * holds the components; the classes come through this context.
 */
const DiffOverlayContext = createContext<ReadonlyMap<string, DiffClass> | null>(null);
const DIFF_STROKE: Partial<Record<DiffClass, string>> = { added: 'var(--canvas-diff-added)', moved: 'var(--canvas-diff-moved)', modified: 'var(--canvas-diff-modified)' };
function DiffOutlines() {
    const overlay = useContext(DiffOverlayContext);
    const editor = useEditor();
    const boxes = useValue(
        'canvas diff outlines',
        () => {
            if (!overlay) return [];
            const out: Array<{ id: string; cls: DiffClass; x: number; y: number; w: number; h: number }> = [];
            for (const [id, cls] of overlay) {
                if (!DIFF_STROKE[cls]) continue;
                const b = editor.getShapePageBounds(id as TLShapeId);
                if (b) out.push({ id, cls, x: b.x, y: b.y, w: b.w, h: b.h });
            }
            return out;
        },
        [editor, overlay],
    );
    if (boxes.length === 0) return null;
    return (
        <svg className="isl-canvas-diff" style={{ position: 'absolute', left: 0, top: 0, overflow: 'visible', pointerEvents: 'none' }} aria-hidden="true">
            {boxes.map((b) => (
                <rect key={b.id} x={b.x - 6} y={b.y - 6} width={b.w + 12} height={b.h + 12} rx={8} fill="none" stroke={DIFF_STROKE[b.cls]} strokeWidth={3} data-diff={b.cls} />
            ))}
        </svg>
    );
}
/**
 * The electrical checks' markers (4.6c, the map's "symbols with a warning get
 * a marker"): a small "!" at the top right of each shape a warning is about,
 * the same size at any zoom. Drawn on the canvas, never exported (an export
 * draws shapes only) and hidden from assistive technology: the checks' list
 * in the side panel says the same in words.
 */
const ElectricalWarningsContext = createContext<ReadonlySet<string>>(new Set());
function ElectricalMarkers() {
    const warned = useContext(ElectricalWarningsContext);
    const editor = useEditor();
    const marks = useValue(
        'electrical check markers',
        () => {
            if (warned.size === 0) return { zoom: 1, at: [] as Array<{ id: string; x: number; y: number }> };
            const at: Array<{ id: string; x: number; y: number }> = [];
            for (const id of warned) {
                const b = editor.getShapePageBounds(id as TLShapeId);
                if (b) at.push({ id, x: b.maxX, y: b.minY });
            }
            return { zoom: editor.getZoomLevel(), at };
        },
        [editor, warned],
    );
    if (marks.at.length === 0) return null;
    const r = 8 / marks.zoom;
    return (
        <svg className="isl-electrical-markers" style={{ position: 'absolute', left: 0, top: 0, overflow: 'visible', pointerEvents: 'none' }} aria-hidden="true">
            {marks.at.map((m) => (
                <g key={m.id} transform={`translate(${m.x} ${m.y})`} data-testid="electrical-marker" data-shape-id={m.id}>
                    <circle r={r} fill="var(--color-content-warning, #7a4e06)" stroke="var(--color-bg-default, #ffffff)" strokeWidth={1.5 / marks.zoom} />
                    <text y={r * 0.45} textAnchor="middle" fontSize={r * 1.3} fontWeight={700} fill="var(--color-bg-default, #ffffff)">
                        !
                    </text>
                </g>
            ))}
        </svg>
    );
}
/**
 * The line "Set scale" measures (4.6e): drawn over the canvas while it is
 * dragged and until the person sets the scale from it or lets it go, the same
 * width at any zoom. Never exported and hidden from assistive technology: the
 * side panel says its length in words.
 */
const MeasureLineContext = createContext<MeasuredLine | null>(null);
function MeasureLineOverlay() {
    const line = useContext(MeasureLineContext);
    const editor = useEditor();
    const zoom = useValue('measure zoom', () => editor.getZoomLevel(), [editor]);
    if (!line) return null;
    const w = 2 / zoom;
    const r = 4 / zoom;
    return (
        <svg className="isl-measure-line" style={{ position: 'absolute', left: 0, top: 0, overflow: 'visible', pointerEvents: 'none' }} aria-hidden="true" data-testid="measure-line">
            <line x1={line.from.x} y1={line.from.y} x2={line.to.x} y2={line.to.y} stroke="var(--color-content-warning, #7a4e06)" strokeWidth={w} strokeDasharray={`${6 / zoom} ${4 / zoom}`} />
            <circle cx={line.from.x} cy={line.from.y} r={r} fill="var(--color-content-warning, #7a4e06)" />
            <circle cx={line.to.x} cy={line.to.y} r={r} fill="var(--color-content-warning, #7a4e06)" />
        </svg>
    );
}
function CanvasOverlays() {
    return (
        <>
            <DiffOutlines />
            <ElectricalMarkers />
            <MeasureLineOverlay />
        </>
    );
}
const TLDRAW_COMPONENTS: TLComponents = { Toolbar: CanvasToolbar, OnTheCanvas: CanvasOverlays };

/**
 * What an exported work item shape shows (4.2d): the key and title this
 * reader sees, by item id, written by the mounted editors from their refs
 * read; an item they do not see exports as "No access".
 */
const EXPORT_LABELS = new Map<string, { key: string; title: string } | null>();
const EXPORT_NO_ACCESS = { label: 'No access' };

/**
 * The work item shape (4.2c, decision 392): a box holding an item id and its
 * size, nothing else (ADR 0005 §6.3). Its props are validated by the canvas
 * schema's own `WORK_ITEM_SHAPE_PROPS`, so the record tldraw accepts is the
 * record Islestone's schema accepts; its face is `WorkItemCard`, the item as
 * this reader may see it now. It holds no text and is never edited in place.
 */
type WorkItemShape = TLBaseShape<typeof WORK_ITEM_SHAPE_TYPE, WorkItemShapeProps>;
class WorkItemShapeUtil extends BaseBoxShapeUtil<WorkItemShape> {
    static override type = WORK_ITEM_SHAPE_TYPE;
    static override props = WORK_ITEM_SHAPE_PROPS;
    override canEdit() {
        return false;
    }
    override getDefaultProps(): WorkItemShapeProps {
        return { workItemId: '', w: WORK_ITEM_SHAPE_SIZE.w, h: WORK_ITEM_SHAPE_SIZE.h };
    }
    override component(shape: WorkItemShape) {
        return (
            <HTMLContainer style={{ width: shape.props.w, height: shape.props.h, pointerEvents: 'all' }}>
                <WorkItemCard workItemId={shape.props.workItemId} />
            </HTMLContainer>
        );
    }
    override indicator(shape: WorkItemShape) {
        return <rect width={shape.props.w} height={shape.props.h} rx={6} ry={6} />;
    }
    /** The exported card (4.2d): a box with the key and title this reader sees, in SVG (no HTML). */
    override toSvg(shape: WorkItemShape) {
        const label = EXPORT_LABELS.get(shape.props.workItemId);
        const title = label ? (label.title.length > 40 ? `${label.title.slice(0, 39)}…` : label.title) : EXPORT_NO_ACCESS.label;
        return (
            <g>
                <rect width={shape.props.w} height={shape.props.h} rx={6} ry={6} fill="var(--color-background, #ffffff)" stroke="var(--color-text-3, #9ca3af)" strokeWidth={1} />
                {label && (
                    <text x={10} y={22} fontSize={12} fontWeight={600} fill="var(--color-text-1, #1d1d1d)">
                        {label.key}
                    </text>
                )}
                <text x={10} y={label ? 42 : 22} fontSize={12} fill="var(--color-text-1, #1d1d1d)">
                    {title}
                </text>
            </g>
        );
    }
}
/** The title block's field names in the reader's language (4.6d), written by the mounted editors. */
const TITLE_BLOCK_LABELS: Record<TitleBlockField, string> = { project: '', site: '', designer: '', revision: '', date: '' };
/** The array layout's words in the reader's language (4.6e), written by the mounted editors. */
const LAYOUT_WORDS: ReturnType<Parameters<typeof createElectricalTldraw>[1]['layoutWords']> = { notToScale: '', facing: () => '' };
/** Where the measuring tool's line goes (4.6e): the mounted editor's state. */
const MEASURE_LISTENER: { current: (line: MeasuredLine | null, done: boolean) => void } = { current: () => undefined };
/** The electrical symbol, the conductor, its terminal binding, the conductor tool (4.6a), the title block (4.6d), the array layout and the measuring tool (4.6e), built on tldraw's runtime. */
const ELECTRICAL = createElectricalTldraw(
    { ShapeUtil, BindingUtil, StateNode, Rectangle2d, Polyline2d, SVGContainer, Vec, createShapeId, createBindingId },
    {
        titleBlockLabels: () => TITLE_BLOCK_LABELS,
        exportKey: (id) => EXPORT_LABELS.get(id)?.key ?? null,
        layoutWords: () => LAYOUT_WORDS,
        onMeasure: (line, done) => MEASURE_LISTENER.current(line, done),
    },
);
/** Every shape is registered whatever the canvas's kind (decision 411), so any canvas renders anywhere. */
const SHAPE_UTILS = [WorkItemShapeUtil, ...ELECTRICAL.shapeUtils];
const BINDING_UTILS = ELECTRICAL.bindingUtils;
const TOOLS = ELECTRICAL.tools;

/** The one selected symbol or conductor, as the electrical inspector reads it. */
function electricalSelectionOf(editor: Editor): ElectricalSelection | null {
    const selected = editor.getSelectedShapes();
    const only = selected.length === 1 ? selected[0] : undefined;
    if (only?.type === ELECTRICAL_SHAPE_TYPE) return { kind: 'symbol', id: only.id, props: (only as unknown as ElectricalShape).props };
    if (only?.type === CONDUCTOR_SHAPE_TYPE) return { kind: 'conductor', id: only.id, props: (only as unknown as ConductorShape).props };
    if (only?.type === TITLE_BLOCK_SHAPE_TYPE) return { kind: 'titleBlock', id: only.id, props: (only as unknown as TitleBlockShape).props };
    if (only?.type === ARRAY_LAYOUT_SHAPE_TYPE) return { kind: 'arrayLayout', id: only.id, props: (only as unknown as ArrayLayoutShape).props };
    return null;
}

/** A tldraw shape's plain text for "Create work items" (stickies, text and geo shapes hold rich text). */
function convertibleText(shape: TLShape): string {
    const richText = (shape.props as { richText?: unknown }).richText;
    if (!richText || typeof richText !== 'object') return '';
    try {
        return richTextPlainText(richText as CanvasRichText);
    } catch {
        return '';
    }
}

function itemShapesOf(editor: Editor): TLShape[] {
    return editor.getCurrentPageShapes().filter((s) => s.type === WORK_ITEM_SHAPE_TYPE);
}

/** The symbols linked to a work item (4.6d, decision 409). */
function linkedSymbolsOf(editor: Editor): ElectricalShape[] {
    return editor.getCurrentPageShapes().filter((s): s is ElectricalShape & TLShape => s.type === ELECTRICAL_SHAPE_TYPE && typeof (s.props as { workItemId?: unknown }).workItemId === 'string') as unknown as ElectricalShape[];
}

/** How many of the canvas's work items it holds: item shapes and linked symbols, against one cap (the store path's mentions). */
function itemsHeld(editor: Editor): number {
    return itemShapesOf(editor).length + linkedSymbolsOf(editor).length;
}

function bindingsOf(list: ReadonlyArray<{ id: string; type: string; fromId: string; toId: string; props: object; meta: object }>): ConvertibleBinding[] {
    return list.map((b) => ({ id: b.id, type: b.type, fromId: b.fromId, toId: b.toId, props: b.props as Record<string, unknown>, meta: b.meta as Record<string, unknown> }));
}

/** What the canvas offers with work items, from the page (`canvasAffordances`, asked on the server). */
export interface CanvasEditorItems {
    config: WorkItemViewConfig;
    affordances: CanvasAffordances;
    pageId: string;
    /** A project canvas's project; `null` on a workspace canvas. */
    projectId: string | null;
}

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
function closeExternalContent(editor: Editor, itemUrl?: (url: string, point: VecLike | undefined) => Promise<boolean>): void {
    editor.registerExternalAssetHandler('url', null);
    editor.registerExternalAssetHandler('file', null);
    editor.registerExternalContentHandler('files', null);
    editor.registerExternalContentHandler('file-replace', null);
    editor.registerExternalContentHandler('embed', null);
    editor.registerExternalContentHandler('svg-text', null);
    editor.registerExternalContentHandler('url', async ({ point, url }) => {
        // An Islestone item page's URL becomes an item shape (4.2c), when the person may place one.
        if (itemUrl && (await itemUrl(url, point))) return;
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
    /** Its provider: the awareness carries presence; `null` for a version's records (4.2d: no presence). */
    provider: HocuspocusProvider | null;
    /** The person, so tldraw leaves their own other tabs out of the collaborators. */
    userId: string;
    /** May the person change the canvas now (their access, the connection, the width)? */
    editable: boolean;
    /** `editor`: the full editor; `preview`: no interface, read-only, fitted to the content (decision 391). */
    variant: 'editor' | 'preview';
    onStatus: (status: CanvasBindingStatus) => void;
    /** What the canvas offers with work items (4.2c); `null` for a reader of no work items (every card reads "No access"). */
    items?: CanvasEditorItems | null;
    /** Tidy up and export (4.2d, `canvasAffordances`), with the canvas's title for the file name; `null`: neither. */
    tools?: { tidyUp: boolean; export: boolean; title: string } | null;
    /** A compare's classes by shape id (4.2d): an outline round each added, moved or changed shape. */
    overlay?: ReadonlyMap<string, DiffClass> | null;
    /**
     * The canvas's page and whether the person may add images to it (4.4c:
     * `viewer.attach` of the page's attachments read, asked on the server).
     * Absent: images are neither drawn nor taken.
     */
    files?: { pageId: string; attach: boolean } | null;
    /** With no `items` (a version's preview, 4.2d): read the item shapes' cards anyway, for a reader of work items. */
    readsItems?: boolean;
    /** The canvas's kind (4.6a, decision 401): what the toolbar offers and the binding admits. Absent: a whiteboard. */
    canvasKind?: CanvasKind;
    /**
     * An electrical design canvas's side panel (4.6a, decision 411: the
     * workspace's setting on, asked on the server) and a starter to draw when
     * it opens empty (decision 412); `null` or absent: neither.
     */
    electrical?: { tools: boolean; starter: CanvasStarter | null; onStarterPlaced?: () => void; printHref?: string | null } | null;
}

const NO_SELECTION: CanvasItemsSelection = { convertible: [], connector: null };
const selectionKey = (s: CanvasItemsSelection) =>
    JSON.stringify([s.convertible.map((c) => [c.shapeId, c.title]), s.connector ? [s.connector.fromItemId, s.connector.toItemId] : null]);

type Dialog =
    | { kind: 'add' }
    | { kind: 'create'; shapes: ElectricalItemRow[] }
    | { kind: 'link'; shapeId: string }
    | { kind: 'dependency'; fromItemId: string; toItemId: string }
    | null;

export default function CanvasEditor(props: CanvasEditorProps) {
    const { items } = props;
    const [itemIds, setItemIds] = useState<string[]>([]);
    const body = (
        <DiffOverlayContext.Provider value={props.overlay ?? null}>
            <CanvasEditorBody {...props} onItemIds={setItemIds} />
        </DiffOverlayContext.Provider>
    );
    if (!items) {
        return (
            <CanvasItemsProvider ids={itemIds} readsItems={props.readsItems ?? false}>
                {body}
            </CanvasItemsProvider>
        );
    }
    return (
        <WorkConfigProvider config={items.config}>
            <CanvasItemsProvider ids={itemIds} readsItems>
                {body}
            </CanvasItemsProvider>
        </WorkConfigProvider>
    );
}

function CanvasEditorBody({
    theme,
    doc,
    provider,
    userId,
    editable,
    variant,
    onStatus,
    items,
    tools,
    files,
    canvasKind = 'whiteboard',
    electrical = null,
    onItemIds,
}: CanvasEditorProps & { onItemIds: (ids: string[]) => void }) {
    const tItems = useTranslations('pages.canvas.items');
    const tImages = useTranslations('pages.canvas.images');
    const apiUrl = useTenantApiUrl();
    const tTools = useTranslations('pages.canvas.tools');
    const toast = useToast();
    const { tenantSlug } = useTenantContext();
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
    const [mode, setMode] = useState<CanvasBindingStatus['mode'] | null>(null);
    const [selection, setSelection] = useState<CanvasItemsSelection>(NO_SELECTION);
    const [itemShapeCount, setItemShapeCount] = useState(0);
    const [selectedShapes, setSelectedShapes] = useState(0);
    const [dialog, setDialog] = useState<Dialog>(null);
    const [electricalSelection, setElectricalSelection] = useState<ElectricalSelection | null>(null);
    const [conductorToolActive, setConductorToolActive] = useState(false);
    const [electricalChecks, setElectricalChecks] = useState<ElectricalChecksReport | null>(null);
    const [designBasis, setDesignBasis] = useState<DesignBasis>({});
    const [electricalTables, setElectricalTables] = useState<ElectricalTablesData | null>(null);
    const [billSettings, setBillSettings] = useState<BillOfMaterialsSettings>({});
    const [scale, setScale] = useState<CanvasScale>({});
    const [layoutStrings, setLayoutStrings] = useState<LayoutStringOption[]>([]);
    const [lineStyle, setLineStyle] = useState<{ style: LineStyle; conductors: number }>({ style: 'singleLine', conductors: 0 });
    const [measure, setMeasure] = useState<{ line: MeasuredLine | null; done: boolean }>({ line: null, done: false });
    const [measureToolActive, setMeasureToolActive] = useState(false);
    const [underlays, setUnderlays] = useState<{ count: number; locked: boolean }>({ count: 0, locked: true });
    const tLayout = useTranslations('electrical.layout');
    // The array layout's words for its face and its export (4.6e).
    useEffect(() => {
        LAYOUT_WORDS.notToScale = tLayout('notToScale');
        LAYOUT_WORDS.facing = (tilt, azimuth) =>
            [tilt !== undefined ? tLayout('tilt', { value: tilt }) : '', azimuth !== undefined ? tLayout('azimuth', { value: azimuth }) : ''].filter((t) => t !== '').join(', ');
    }, [tLayout]);
    // The measuring tool's line (4.6e) comes here while this editor is mounted.
    useLayoutEffect(() => {
        MEASURE_LISTENER.current = (line, done) => setMeasure({ line, done });
        return () => {
            MEASURE_LISTENER.current = () => undefined;
        };
    }, []);
    const tElectrical = useTranslations('electrical') as unknown as ElectricalTranslator;
    const tBlock = useTranslations('electrical.titleBlock');
    // The title block's field names for its face and its export (4.6d).
    useEffect(() => {
        for (const field of TITLE_BLOCK_FIELDS) TITLE_BLOCK_LABELS[field] = tBlock(field);
    }, [tBlock]);
    // Read by the selection's reaction: a selected symbol's proposed title (4.6d).
    const symbolTitleRef = useRef<(props: ElectricalShapeProps) => string>((props) => symbolItemTitle(tElectrical, props));
    useLayoutEffect(() => {
        symbolTitleRef.current = (props) => symbolItemTitle(tElectrical, props);
    }, [tElectrical]);
    const refs = useCanvasItemRefs();
    // What an exported item shape shows: the key and title this reader sees (4.2d).
    useEffect(() => {
        for (const ref of refs.values()) EXPORT_LABELS.set(ref.id, ref.access === 'read' ? { key: ref.key, title: ref.title } : null);
    }, [refs]);
    // Images (4.4c): an asset names an embedded attachment of this page; it is drawn from the page's preview route.
    const filesPageId = files?.pageId ?? null;
    const assetStore = useMemo<TLAssetStore>(
        () => ({
            // Never tldraw's own upload: files reach the canvas through `placeImages` below.
            upload: async () => {
                throw new Error('Images are uploaded through the page.');
            },
            resolve: (asset) => {
                const src = asset.props.src;
                if (!filesPageId || typeof src !== 'string' || !src.startsWith(CANVAS_STORE_SRC_PREFIX)) return null;
                const id = src.slice(CANVAS_STORE_SRC_PREFIX.length);
                return CANVAS_ATTACHMENT_ID_PATTERN.test(id) ? apiUrl(pageFileReadPath(filesPageId, id, 'preview')) : null;
            },
        }),
        [apiUrl, filesPageId],
    );
    // An electrical design takes images as its underlay (4.6e, decision 414), where its tools are offered.
    const takesImages = variant === 'editor' && files?.attach === true && mode === 'editing' && (canvasKind === 'whiteboard' || (canvasKind === 'electricalDesign' && electrical?.tools === true));
    const underlayPlacement = canvasKind === 'electricalDesign';
    /** Upload each image as the page's embedded attachment, wait for its check, then place its shape. */
    const placeImages = useCallback(
        async (list: readonly File[], point?: VecLike) => {
            const editor = editorRef.current;
            if (!editor || !filesPageId) return;
            const images = list.filter((f) => TAKEN_IMAGE_TYPES.has(f.type));
            if (images.length < list.length) toast.error(tImages('typeRefused'));
            if (images.length === 0) return;
            toast.success(tImages('uploading', { count: images.length }));
            let offset = 0;
            for (const file of images) {
                try {
                    const attachmentId = await uploadEmbeddedImage(apiUrl, filesPageId, file);
                    const waited = await waitForEmbeddedImage(apiUrl, filesPageId, attachmentId);
                    if (waited.outcome !== 'ready') {
                        toast.error(waited.outcome === 'held' ? tImages('held') : waited.outcome === 'notAnImage' ? tImages('typeRefused') : tImages('notReady'));
                        continue;
                    }
                    if (editorRef.current !== editor || bindingRef.current?.status().mode !== 'editing') continue;
                    const width = waited.attachment.imageWidth ?? IMAGE_PLACED_MAX;
                    const height = waited.attachment.imageHeight ?? IMAGE_PLACED_MAX;
                    const fit = Math.min(1, IMAGE_PLACED_MAX / Math.max(width, height));
                    const w = Math.max(1, Math.round(width * fit));
                    const h = Math.max(1, Math.round(height * fit));
                    const at = point ?? editor.getViewportPageBounds().center;
                    const assetId = AssetRecordType.createId();
                    const shapeId = createShapeId();
                    const mimeType = waited.attachment.contentType;
                    editor.run(() => {
                        editor.createAssets([
                            {
                                id: assetId,
                                typeName: 'asset',
                                type: 'image',
                                props: {
                                    w: width,
                                    h: height,
                                    // The attachment row holds the name; the document holds the id alone.
                                    name: '',
                                    isAnimated: mimeType === 'image/gif',
                                    mimeType: mimeType && TAKEN_IMAGE_TYPES.has(mimeType) ? mimeType : null,
                                    src: `${CANVAS_STORE_SRC_PREFIX}${attachmentId}`,
                                },
                                meta: {},
                            },
                        ]);
                        editor.createShape({ id: shapeId, type: IMAGE_SHAPE_TYPE, x: at.x - w / 2 + offset, y: at.y - h / 2 + offset, props: { w, h, assetId } });
                        if (underlayPlacement) {
                            // An underlay (4.6e) lies under everything and is locked, so the layouts and symbols over it can be worked on.
                            editor.sendToBack([shapeId]);
                            const placed = editor.getShape(shapeId);
                            if (placed) editor.store.put([{ ...placed, isLocked: true }]);
                            editor.selectNone();
                        } else {
                            editor.select(shapeId);
                        }
                    });
                    offset += 24;
                } catch (err) {
                    const refusal = refusalOf(err);
                    toast.error(
                        refusal?.status === 413 || refusal?.code === 'FILE_TOO_LARGE'
                            ? tImages('tooLarge')
                            : refusal?.code === 'TOO_MANY_ATTACHMENTS'
                              ? tImages('tooMany')
                              : (refusal?.message ?? tImages('uploadFailed')),
                    );
                }
            }
        },
        [apiUrl, filesPageId, tImages, toast, underlayPlacement],
    );
    const imagesRef = useRef<{ takes: boolean; place: typeof placeImages }>({ takes: false, place: placeImages });
    const resolver = useCanvasItemResolver();
    const writes = useCanvasItemWrites(items?.pageId ?? '');

    /** Place item shapes for `ids` around `point` (the viewport's centre); `false` when the canvas cannot take them now. */
    const placeItems = useCallback(
        (ids: readonly string[], point?: VecLike): boolean => {
            const editor = editorRef.current;
            if (!editor || ids.length === 0 || bindingRef.current?.status().mode !== 'editing') return false;
            if (itemShapeRoom(itemsHeld(editor)) < ids.length) {
                toast.error(tItems('full', { limit: CANVAS_LIMITS.workItemShapes }));
                return false;
            }
            const spots = gridPlacement(point ?? editor.getViewportPageBounds().center, ids.length);
            const created: Array<TLShapePartial<WorkItemShape>> = ids.map((workItemId, i) => ({
                id: createShapeId(),
                type: WORK_ITEM_SHAPE_TYPE,
                x: spots[i]!.x,
                y: spots[i]!.y,
                props: { workItemId, w: WORK_ITEM_SHAPE_SIZE.w, h: WORK_ITEM_SHAPE_SIZE.h },
            }));
            editor.run(() => {
                editor.createShapes<WorkItemShape>(created);
                editor.select(...created.map((c) => c.id));
            });
            return true;
        },
        [tItems, toast],
    );

    /**
     * A pasted or dropped key or item URL to an item shape, when the item is one
     * the person may see: at the drop's point, else (a paste) at the pointer's
     * last place on the canvas, so pasted items do not stack at the centre.
     */
    const placePasted = useCallback(
        async (hit: PastedItem, point: VecLike | undefined): Promise<void> => {
            const id = hit.kind === 'key' ? await resolver.byKey(hit.key) : await resolver.byId(hit.id);
            if (!id) {
                toast.error(tItems('pasteUnknown', { key: hit.kind === 'key' ? hit.key : hit.id }));
                return;
            }
            const editor = editorRef.current;
            placeItems([id], point ?? (editor ? { x: editor.inputs.currentPagePoint.x, y: editor.inputs.currentPagePoint.y } : undefined));
        },
        [placeItems, resolver, tItems, toast],
    );

    /**
     * Turn the shapes "Create work items" made items from into item shapes
     * (decision 393), and link each symbol to its item (4.6d, decision 409),
     * in one editor batch; returns the items left unplaced (a bill of
     * materials line's, and any whose shape is gone).
     */
    const convertShapes = useCallback((created: readonly CanvasCreatedItem[]): CanvasCreatedItem[] => {
        const editor = editorRef.current;
        if (!editor || bindingRef.current?.status().mode !== 'editing') return [...created];
        const shapes = new Map<string, ConvertibleShape>();
        const bindings: ConvertibleBinding[] = [];
        const links: Array<{ shape: TLShape; workItemId: string }> = [];
        const converted: Array<{ shapeId: string; workItemId: string }> = [];
        const unplaced: CanvasCreatedItem[] = [];
        for (const item of created) {
            const shape = item.shapeId ? editor.getShape(item.shapeId as TLShapeId) : undefined;
            if (shape?.type === ELECTRICAL_SHAPE_TYPE) {
                links.push({ shape, workItemId: item.workItemId });
                continue;
            }
            if (!item.shapeId || !shape || !isConvertibleShapeType(shape.type)) {
                unplaced.push(item);
                continue;
            }
            converted.push({ shapeId: item.shapeId, workItemId: item.workItemId });
            shapes.set(shape.id, shape as unknown as ConvertibleShape);
            bindings.push(...bindingsOf(editor.getBindingsToShape(shape.id, 'arrow')));
        }
        const plan = planConversion(converted, shapes, bindings, () => createShapeId());
        if (plan.create.length > 0 || links.length > 0) {
            editor.run(() => {
                if (links.length > 0) editor.store.put(links.map(({ shape, workItemId }) => ({ ...shape, props: { ...(shape.props as object), workItemId } }) as TLShape));
                if (plan.create.length > 0) {
                    editor.createShapes(plan.create as unknown as Array<TLShapePartial<WorkItemShape>>);
                    if (plan.rebind.length > 0) editor.updateBindings(plan.rebind.map((b) => ({ id: b.id, type: b.type, toId: b.toId }) as unknown as TLBindingUpdate));
                    editor.deleteShapes(plan.remove as TLShapeId[]);
                    editor.select(...plan.create.map((c) => c.id as TLShapeId));
                }
            });
        }
        const skipped = new Set(plan.skipped);
        return [...created.filter((c) => skipped.has(c.workItemId)), ...unplaced];
    }, []);

    const onCreated = useCallback(
        (created: CanvasCreatedItem[]) => {
            let unplaced: CanvasCreatedItem[];
            try {
                unplaced = convertShapes(created);
            } catch {
                unplaced = [...created];
            }
            const keys = (list: readonly CanvasCreatedItem[]) => list.map((c) => c.key).join(', ');
            // A bill of materials line's item has no shape of its own: it is placed as an item shape (4.6d).
            const lines = unplaced.filter((c) => c.line !== undefined);
            if (lines.length > 0 && placeItems(lines.map((c) => c.workItemId))) unplaced = unplaced.filter((c) => c.line === undefined);
            if (unplaced.length === 0) {
                toast.success(tItems('created', { count: created.length, keys: keys(created) }));
                return;
            }
            toast.error(tItems('notPlaced', { count: unplaced.length, keys: keys(unplaced) }), {
                action: { label: tItems('placeAgain'), onClick: () => void placeItems(unplaced.map((c) => c.workItemId)) },
            });
        },
        [convertShapes, placeItems, tItems, toast],
    );

    /** Link a symbol to a work item the person may see, or (`null`) take the link off (4.6d): their own edit. */
    const linkSymbol = useCallback(
        (shapeId: string, workItemId: string | null) => {
            const editor = editorRef.current;
            if (!editor || bindingRef.current?.status().mode !== 'editing') return;
            const shape = editor.getShape(shapeId as TLShapeId);
            if (!shape || shape.type !== ELECTRICAL_SHAPE_TYPE) return;
            if (workItemId && itemShapeRoom(itemsHeld(editor)) < 1) {
                toast.error(tItems('full', { limit: CANVAS_LIMITS.workItemShapes }));
                return;
            }
            const props: Record<string, unknown> = { ...(shape.props as Record<string, unknown>) };
            if (workItemId) props.workItemId = workItemId;
            else delete props.workItemId;
            editor.run(() => editor.store.put([{ ...shape, props } as TLShape]));
        },
        [tItems, toast],
    );
    /** "Create work items" from the side panel (4.6d): a symbol's rows get their proposed title. */
    const createRows = useCallback((rows: ElectricalItemRow[]) => {
        const editor = editorRef.current;
        if (!editor || rows.length === 0) return;
        const titled = rows.map((row) => {
            if (!('shapeId' in row) || row.title) return row;
            const shape = editor.getShape(row.shapeId as TLShapeId);
            return shape?.type === ELECTRICAL_SHAPE_TYPE ? { ...row, title: symbolTitleRef.current((shape as unknown as ElectricalShape).props) } : row;
        });
        setDialog({ kind: 'create', shapes: titled });
    }, []);

    // Read each time the editor mounts: the latest items context and pasting rule.
    const pasteRef = useRef<{ allowed: boolean; place: typeof placePasted }>({ allowed: false, place: placePasted });
    useLayoutEffect(() => {
        editableRef.current = editable;
        onStatusRef.current = onStatus;
        pasteRef.current = { allowed: !!items?.affordances.placeItems && variant === 'editor', place: placePasted };
        imagesRef.current = { takes: takesImages, place: placeImages };
    });

    // The person's access changed: the binding and the editor follow it.
    useEffect(() => {
        bindingRef.current?.setEditable(editable);
        const editor = editorRef.current;
        if (editor) editor.updateInstanceState({ isReadonly: bindingRef.current?.status().mode !== 'editing' });
    }, [editable]);

    /** "Tidy up" (decision 381): dagre and the host load now, never with the page. */
    const tidyUp = useCallback(
        async (direction: TidyUpDirection) => {
            const editor = editorRef.current;
            if (!editor || bindingRef.current?.status().mode !== 'editing') return;
            try {
                const { runTidyUp } = await import('./auto-layout-host');
                const moved = runTidyUp(editor as unknown as Parameters<typeof runTidyUp>[0], direction);
                if (moved === 0) toast.success(tTools('tidyNothing'));
            } catch {
                toast.error(tTools('tidyFailed'));
            }
        },
        [tTools, toast],
    );
    /** PNG or SVG (decision 384), made here and downloaded; nothing is sent or audited. */
    const exportTitle = tools?.title ?? '';
    const exportImage = useCallback(
        async (format: CanvasExportFormat, theme: CanvasExportTheme) => {
            const editor = editorRef.current;
            if (!editor) return;
            try {
                const { exportCanvas, EmptyCanvasExportError } = await import('./export/canvas-export');
                try {
                    await exportCanvas(editor as unknown as Parameters<typeof exportCanvas>[0], {
                        format,
                        theme,
                        scope: editor.getSelectedShapeIds().length > 0 ? 'selection' : 'canvas',
                        title: exportTitle,
                    });
                } catch (err) {
                    toast.error(err instanceof EmptyCanvasExportError ? tTools('exportEmpty') : tTools('exportFailed'));
                }
            } catch {
                toast.error(tTools('exportFailed'));
            }
        },
        [exportTitle, tTools, toast],
    );

    /** Place a symbol at the middle of the view, selected (the palette). */
    const placeSymbol = useCallback((symbol: ElectricalSymbolId) => {
        const editor = editorRef.current;
        if (!editor || bindingRef.current?.status().mode !== 'editing') return;
        const props = defaultElectricalProps(symbol);
        const { w, h } = electricalSize(props);
        const at = editor.getViewportPageBounds().center;
        const id = createShapeId();
        editor.run(() => {
            editor.createShape<ElectricalShape>({ id, type: ELECTRICAL_SHAPE_TYPE, x: Math.round(at.x - w / 2), y: Math.round(at.y - h / 2), props });
            editor.setCurrentTool('select');
            editor.select(id);
        });
    }, []);
    /** "Title block" (4.6d): one a drawing; placed at the middle of the view, or the one there selected and shown. */
    const placeTitleBlock = useCallback(() => {
        const editor = editorRef.current;
        if (!editor || bindingRef.current?.status().mode !== 'editing') return;
        const existing = editor.getCurrentPageShapes().find((s) => s.type === TITLE_BLOCK_SHAPE_TYPE);
        if (existing) {
            editor.select(existing.id);
            editor.zoomToSelection({ animation: { duration: 200 } });
            return;
        }
        const at = editor.getViewportPageBounds().center;
        const id = createShapeId();
        editor.run(() => {
            editor.createShape<TitleBlockShape>({ id, type: TITLE_BLOCK_SHAPE_TYPE, x: Math.round(at.x - TITLE_BLOCK_SIZE.w / 2), y: Math.round(at.y - TITLE_BLOCK_SIZE.h / 2), props: defaultTitleBlockProps() });
            editor.setCurrentTool('select');
            editor.select(id);
        });
    }, []);
    /** The inspector's change: a value set, or taken off the shape (never kept as an empty key). */
    const changeElectrical = useCallback((id: string, change: ElectricalPropsChange) => {
        const editor = editorRef.current;
        if (!editor || bindingRef.current?.status().mode !== 'editing') return;
        const shape = editor.getShape(id as TLShapeId);
        if (!shape || (shape.type !== ELECTRICAL_SHAPE_TYPE && shape.type !== CONDUCTOR_SHAPE_TYPE && shape.type !== TITLE_BLOCK_SHAPE_TYPE)) return;
        const props: Record<string, unknown> = { ...(shape.props as Record<string, unknown>) };
        for (const [key, value] of Object.entries(change)) {
            if (value === undefined) delete props[key];
            else props[key] = value;
        }
        editor.run(() => editor.store.put([{ ...shape, props } as TLShape]));
    }, []);
    /** "Turn": a quarter turn about the symbol's middle, so its terminals stay on the diagram's grid. */
    const turnSymbol = useCallback((id: string) => {
        const editor = editorRef.current;
        if (!editor || bindingRef.current?.status().mode !== 'editing') return;
        editor.rotateShapesBy([id as TLShapeId], Math.PI / 2);
    }, []);
    // The starter (decision 412): drawn once, as the person's own edit, on the empty canvas it was asked for.
    const starter = electrical?.starter ?? null;
    const onStarterPlaced = electrical?.onStarterPlaced;
    const starterDone = useRef(false);
    useEffect(() => {
        const editor = editorRef.current;
        if (!starter || starterDone.current || !editor || mode !== 'editing' || canvasKind !== 'electricalDesign') return;
        starterDone.current = true;
        if (editor.getCurrentPageShapeIds().size === 0) {
            const at = editor.getViewportPageBounds().center;
            const records = solarStarter({ x: Math.round(at.x), y: Math.round(at.y - 340) }, (kind) => (kind === 'shape' ? createShapeId() : createBindingId()));
            editor.run(() => {
                editor.createShapes(records.shapes as unknown as TLShapePartial[]);
                editor.createBindings(records.bindings as unknown as Parameters<Editor['createBindings']>[0]);
                editor.selectNone();
            });
            editor.zoomToFit();
        }
        onStarterPlaced?.();
    }, [canvasKind, mode, onStarterPlaced, starter]);

    /** A design basis value typed in the checks (4.6c): the person's own edit of the document record. */
    const changeDesignBasis = useCallback((name: DesignBasisFieldName, value: number | undefined) => {
        const editor = editorRef.current;
        if (!editor || bindingRef.current?.status().mode !== 'editing') return;
        writeDesignBasis(editor, name, value);
    }, []);
    /** The drawing's line style (4.6h): the person's own edit of the document record, while the drawing holds no conductor. */
    const changeLineStyle = useCallback((style: LineStyle) => {
        const editor = editorRef.current;
        if (!editor || bindingRef.current?.status().mode !== 'editing') return;
        writeLineStyle(editor, style);
    }, []);
    /** The bill of materials' conductor margin (4.6d): the person's own edit of the document record. */
    const changeMargin = useCallback((value: number | undefined) => {
        const editor = editorRef.current;
        if (!editor || bindingRef.current?.status().mode !== 'editing') return;
        writeConductorMargin(editor, value);
    }, []);
    /** "Array layout" (4.6e): a new layout at the middle of the view, at the drawing's scale, selected. */
    const placeArrayLayout = useCallback(() => {
        const editor = editorRef.current;
        if (!editor || bindingRef.current?.status().mode !== 'editing') return;
        const props = defaultArrayLayoutProps(canvasScaleOf(editor.getDocumentSettings().meta).unitsPerMetre);
        const at = editor.getViewportPageBounds().center;
        const id = createShapeId();
        editor.run(() => {
            editor.createShape<ArrayLayoutShape>({ id, type: ARRAY_LAYOUT_SHAPE_TYPE, x: Math.round(at.x - props.w / 2), y: Math.round(at.y - props.h / 2), props });
            editor.setCurrentTool('select');
            editor.select(id);
        });
    }, []);
    /** Write a layout's new props, one undo; `false` when there is none to write. */
    const putLayout = useCallback((id: string, next: (props: ArrayLayoutShapeProps, unitsPerMetre: number | undefined) => ArrayLayoutShapeProps | null): boolean => {
        const editor = editorRef.current;
        if (!editor || bindingRef.current?.status().mode !== 'editing') return false;
        const shape = editor.getShape(id as TLShapeId);
        if (!shape || shape.type !== ARRAY_LAYOUT_SHAPE_TYPE) return false;
        const props = next(shape.props as unknown as ArrayLayoutShapeProps, canvasScaleOf(editor.getDocumentSettings().meta).unitsPerMetre);
        if (!props) return false;
        editor.run(() => editor.store.put([{ ...shape, props } as unknown as TLShape]));
        return true;
    }, []);
    /** The inspector's change to a layout (4.6e): its grid kept by row and column, its size worked out again. */
    const changeLayout = useCallback((id: string, change: ArrayLayoutChange) => putLayout(id, (props, upm) => changeArrayLayout(props, change, upm)), [putLayout]);
    /** Modules put in a string, or taken out of one (4.6e). */
    const assignLayoutModules = useCallback((id: string, indexes: number[], stringId: string | null) => putLayout(id, (props) => assignModules(props, indexes, stringId)), [putLayout]);
    /** "Apply tilt and azimuth to its strings" (4.6e): the layout's facing written on the strings its modules belong to, one undo. */
    const applyLayoutFacing = useCallback((id: string): number => {
        const editor = editorRef.current;
        if (!editor || bindingRef.current?.status().mode !== 'editing') return 0;
        const layout = editor.getShape(id as TLShapeId);
        if (!layout || layout.type !== ARRAY_LAYOUT_SHAPE_TYPE) return 0;
        const props = layout.props as unknown as ArrayLayoutShapeProps;
        const facing: Record<string, number> = {};
        if (typeof props.tiltDeg === 'number') facing.tiltDeg = props.tiltDeg;
        if (typeof props.azimuthDeg === 'number') facing.azimuthDeg = props.azimuthDeg;
        if (Object.keys(facing).length === 0) return 0;
        const used = new Set(props.cells.filter((c) => c >= 1).map((c) => props.strings[c - 1]));
        const changed = props.strings.flatMap((sid) => {
            const shape = sid && used.has(sid) ? editor.getShape(sid as TLShapeId) : undefined;
            if (!shape || shape.type !== ELECTRICAL_SHAPE_TYPE) return [];
            const symbol = (shape.props as ElectricalShapeProps).symbol;
            // A PV string or array faces one way; a lone module's symbol carries no facing.
            if (symbol !== 'pv-string' && symbol !== 'pv-array') return [];
            return [{ ...shape, props: { ...(shape.props as object), ...facing } } as TLShape];
        });
        if (changed.length > 0) editor.run(() => editor.store.put(changed));
        return changed.length;
    }, []);
    /** The drawing's scale typed, or set from the measured line (4.6e): every layout drawn again at it, one undo. */
    const changeScale = useCallback((unitsPerMetre: number | undefined) => {
        const editor = editorRef.current;
        if (!editor || bindingRef.current?.status().mode !== 'editing') return;
        writeCanvasScale(editor, unitsPerMetre, (props, upm) => rescaleArrayLayout(props as ArrayLayoutShapeProps, upm));
    }, []);
    const measuredUnits = measure.line ? Math.hypot(measure.line.to.x - measure.line.from.x, measure.line.to.y - measure.line.from.y) : null;
    /** "Set scale" from the measured line and its length in metres; `false` when they give no scale within bounds. */
    const setScaleFromLine = useCallback(
        (metres: number): boolean => {
            if (measuredUnits === null) return false;
            const upm = scaleFromLine(measuredUnits, metres);
            if (upm === null) return false;
            changeScale(upm);
            setMeasure({ line: null, done: false });
            return true;
        },
        [changeScale, measuredUnits],
    );
    /** "Set scale" (4.6e): the measuring tool on, or off and its line let go. */
    const toggleMeasureTool = useCallback(() => {
        const editor = editorRef.current;
        if (!editor) return;
        if (editor.getCurrentToolId() === MEASURE_TOOL_ID) {
            editor.setCurrentTool('select');
            setMeasure({ line: null, done: false });
        } else {
            setMeasure({ line: null, done: false });
            editor.setCurrentTool(MEASURE_TOOL_ID);
        }
    }, []);
    /** Lock or unlock the drawing's underlays (4.6e): a locked underlay does not move under the layouts. */
    const lockUnderlays = useCallback((locked: boolean) => {
        const editor = editorRef.current;
        if (!editor || bindingRef.current?.status().mode !== 'editing') return;
        const images = editor.getCurrentPageShapes().filter((sh) => sh.type === IMAGE_SHAPE_TYPE && sh.isLocked !== locked);
        if (images.length > 0) editor.run(() => editor.store.put(images.map((sh) => ({ ...sh, isLocked: locked }))));
    }, []);
    /** A check's "Show on the canvas": its shapes selected and in view. */
    const showShapes = useCallback((ids: string[]) => {
        const editor = editorRef.current;
        if (!editor) return;
        const present = ids.filter((id) => editor.getShape(id as TLShapeId)) as TLShapeId[];
        if (present.length === 0) return;
        editor.select(...present);
        editor.zoomToSelection({ animation: { duration: 200 } });
    }, []);

    const showElectrical = variant === 'editor' && canvasKind === 'electricalDesign' && electrical?.tools === true;
    // Read once by the editor's mount (the checks run only where the panel shows them).
    const showElectricalRef = useRef(showElectrical);
    useLayoutEffect(() => {
        showElectricalRef.current = showElectrical;
    }, [showElectrical]);
    const warned = useMemo(() => (showElectrical && electricalChecks ? warnedShapes(electricalChecks.results) : new Set<string>()), [electricalChecks, showElectrical]);
    const showBar = variant === 'editor' && !!items;
    const showTools = variant === 'editor' && !!tools && (tools.tidyUp || tools.export);
    const room = itemShapeRoom(itemShapeCount);
    const from = dialog?.kind === 'dependency' ? refs.get(dialog.fromItemId) : undefined;
    const to = dialog?.kind === 'dependency' ? refs.get(dialog.toItemId) : undefined;

    return (
        <div className="isl-canvas flex h-full w-full flex-col" data-tldraw-version={TLDRAW_VERSION} data-variant={variant}>
            {(showBar || showTools) && (
                <div className="flex flex-wrap items-center gap-tight border-b border-border-subtle p-2">
                    {showBar && items && (
                        <CanvasItemsBar
                            affordances={items.affordances}
                            editable={mode === 'editing'}
                            selection={selection}
                            onAdd={() => setDialog({ kind: 'add' })}
                            onCreate={() => setDialog({ kind: 'create', shapes: selection.convertible })}
                            onDependency={() => selection.connector && setDialog({ kind: 'dependency', ...selection.connector })}
                        />
                    )}
                    {showTools && tools && (
                        <CanvasTools
                            tidyUp={tools.tidyUp}
                            exportable={tools.export}
                            editable={mode === 'editing'}
                            selectedShapes={selectedShapes}
                            onTidyUp={(direction) => void tidyUp(direction)}
                            onExport={(format, theme) => void exportImage(format, theme)}
                        />
                    )}
                </div>
            )}
            <div className="flex min-h-0 w-full flex-1">
                <div className="min-h-0 min-w-0 flex-1">
                <CanvasKindContext.Provider value={canvasKind}>
                <ElectricalWarningsContext.Provider value={warned}>
                <CanvasImagesContext.Provider value={takesImages}>
                <MeasureLineContext.Provider value={showElectrical ? measure.line : null}>
                <Tldraw
                    user={user}
                    options={TLDRAW_OPTIONS}
                    overrides={TLDRAW_OVERRIDES[canvasKind]}
                    components={TLDRAW_COMPONENTS}
                    shapeUtils={SHAPE_UTILS}
                    bindingUtils={BINDING_UTILS}
                    tools={TOOLS}
                    assetUrls={ASSET_URLS}
                    textOptions={TEXT_OPTIONS}
                    assets={assetStore}
                    acceptedImageMimeTypes={takesImages ? IMAGE_FILE_TYPES : NO_FILE_TYPES}
                    acceptedVideoMimeTypes={NO_FILE_TYPES}
                    hideUi={variant === 'preview'}
                    onMount={(editor) => {
                        editorRef.current = editor;
                        const here = { origin: window.location.origin, tenantSlug };
                        closeExternalContent(editor, async (url, point) => {
                            if (!pasteRef.current.allowed) return false;
                            const hit = pastedItem(url, here);
                            if (!hit) return false;
                            await pasteRef.current.place(hit, point);
                            return true;
                        });
                        // Dropped, pasted or picked image files (4.4c): uploaded as the page's embedded attachments, never read here.
                        editor.registerExternalContentHandler('files', async ({ files: dropped, point }) => {
                            if (imagesRef.current.takes) await imagesRef.current.place(dropped, point);
                        });
                        // A pasted key becomes an item shape (decision 131's grammar); any other text is tldraw's own.
                        editor.registerExternalContentHandler('text', async (info) => {
                            const hit = pasteRef.current.allowed ? pastedItem(info.text, here) : null;
                            if (hit) await pasteRef.current.place(hit, info.point);
                            else await defaultHandleExternalTextContent(editor, info);
                        });
                        editor.updateInstanceState({ isReadonly: true });
                        const binding = bindCanvas({
                            doc,
                            store: editor.store as unknown as CanvasStoreLike,
                            editable: editableRef.current,
                            kind: canvasKind,
                            onStatus: (status) => {
                                editor.updateInstanceState({ isReadonly: status.mode !== 'editing' });
                                setMode(status.mode);
                                onStatusRef.current(status);
                            },
                        });
                        bindingRef.current = binding;
                        setMode(binding.status().mode);
                        editor.updateInstanceState({ isReadonly: binding.status().mode !== 'editing' });
                        // Presence rides the live document's provider; a version's records have none (4.2d).
                        const stopOwn = variant === 'editor' && provider ? shareOwnPresence(editor, provider) : () => undefined;
                        const stopPeers = provider ? showPeers(editor, provider) : () => undefined;
                        // The work items the canvas holds (the refs read) and how many item shapes (the cap's room).
                        let idsKey = '';
                        const stopItems = react('canvas work items', () => {
                            // Item shapes and, on an electrical design, linked symbols (4.6d): one cap, one refs read.
                            const shapes = [...itemShapesOf(editor), ...linkedSymbolsOf(editor)];
                            const ids = [...new Set(shapes.map((s) => (s.props as { workItemId?: unknown }).workItemId).filter((id): id is string => typeof id === 'string'))].sort();
                            setItemShapeCount(shapes.length);
                            const key = ids.join(',');
                            if (key !== idsKey) {
                                idsKey = key;
                                onItemIds(ids);
                            }
                        });
                        // What the bar offers for the selection.
                        let selKey = selectionKey(NO_SELECTION);
                        const stopSelection = react('canvas item selection', () => {
                            const selected = editor.getSelectedShapes();
                            setSelectedShapes(selected.filter((s) => s.type !== 'arrow').length);
                            // Stickies, text and geo shapes with text, and (4.6d) symbols not yet linked to an item.
                            const convertible = selected
                                .flatMap((s) =>
                                    isConvertibleShapeType(s.type)
                                        ? [{ shapeId: s.id as string, title: proposedTitle(convertibleText(s)) }]
                                        : s.type === ELECTRICAL_SHAPE_TYPE && !(s.props as { workItemId?: unknown }).workItemId
                                          ? [{ shapeId: s.id as string, title: proposedTitle(symbolTitleRef.current((s as unknown as ElectricalShape).props)) }]
                                          : [],
                                )
                                .filter((c) => c.title.length > 0);
                            let connector: CanvasItemsSelection['connector'] = null;
                            const only = selected.length === 1 ? selected[0] : undefined;
                            if (only && only.type === 'arrow') {
                                const ends = bindingsOf(editor.getBindingsFromShape(only, 'arrow'));
                                const shapes = new Map<string, { type: string; props: Record<string, unknown> }>();
                                for (const b of ends) {
                                    const target = editor.getShape(b.toId as TLShapeId);
                                    if (target) shapes.set(target.id, { type: target.type, props: target.props as Record<string, unknown> });
                                }
                                connector = connectorItems(only.id, ends, shapes);
                            }
                            const next = { convertible, connector };
                            const key = selectionKey(next);
                            if (key !== selKey) {
                                selKey = key;
                                setSelection(next);
                            }
                        });
                        // The electrical inspector's selection and whether the conductor tool is on (4.6a).
                        let electricalKey = '';
                        const stopElectrical = react('canvas electrical selection', () => {
                            const next = electricalSelectionOf(editor);
                            const key = next ? JSON.stringify([next.id, next.props]) : '';
                            if (key !== electricalKey) {
                                electricalKey = key;
                                setElectricalSelection(next);
                            }
                            setConductorToolActive(editor.getCurrentToolId() === CONDUCTOR_TOOL_ID);
                            setMeasureToolActive(editor.getCurrentToolId() === MEASURE_TOOL_ID);
                            // The underlays (4.6e): how many, and whether every one is locked.
                            const images = canvasKind === 'electricalDesign' ? editor.getCurrentPageShapes().filter((sh) => sh.type === IMAGE_SHAPE_TYPE) : [];
                            const count = images.length;
                            const locked = images.every((sh) => sh.isLocked);
                            setUnderlays((prev) => (prev.count === count && prev.locked === locked ? prev : { count, locked }));
                        });
                        // The electrical checks (4.6c): run again whenever a value or a terminal binding changes, never stored.
                        const stopChecks =
                            canvasKind === 'electricalDesign' && showElectricalRef.current
                                ? watchElectricalChecks(editor, react, (reading) => {
                                      setElectricalChecks(reading.report);
                                      setDesignBasis(reading.basis);
                                      setElectricalTables(reading.tables);
                                      setBillSettings(reading.billSettings);
                                      setScale(reading.scale);
                                      setLayoutStrings(reading.strings);
                                      setLineStyle({ style: reading.lineStyle, conductors: reading.conductors });
                                  })
                                : () => undefined;
                        if (variant === 'preview') {
                            fitToContent(editor);
                            if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(() => fitToContent(editor));
                        }
                        return () => {
                            stopItems();
                            stopSelection();
                            stopElectrical();
                            stopChecks();
                            stopOwn();
                            stopPeers();
                            binding.destroy();
                            bindingRef.current = null;
                            editorRef.current = null;
                        };
                    }}
                />
                </MeasureLineContext.Provider>
                </CanvasImagesContext.Provider>
                </ElectricalWarningsContext.Provider>
                </CanvasKindContext.Provider>
                </div>
                {showElectrical && (
                    <ElectricalPanel
                        editable={mode === 'editing'}
                        selection={electricalSelection}
                        selectedCount={selectedShapes}
                        conductorToolActive={conductorToolActive}
                        onPlace={placeSymbol}
                        onConductorTool={() => editorRef.current?.setCurrentTool(conductorToolActive ? 'select' : CONDUCTOR_TOOL_ID)}
                        onChange={changeElectrical}
                        onTurn={turnSymbol}
                        library
                        checks={electricalChecks}
                        designBasis={designBasis}
                        onDesignBasisChange={changeDesignBasis}
                        onShowShapes={showShapes}
                        onPlaceTitleBlock={placeTitleBlock}
                        tables={electricalTables}
                        billSettings={billSettings}
                        onMarginChange={changeMargin}
                        items={
                            items
                                ? {
                                      mayLink: items.affordances.placeItems,
                                      mayCreate: items.affordances.createWorkItems,
                                      room,
                                      onLink: (shapeId) => setDialog({ kind: 'link', shapeId }),
                                      onUnlink: (shapeId) => linkSymbol(shapeId, null),
                                      onCreate: createRows,
                                  }
                                : null
                        }
                        title={tools?.title ?? ''}
                        printHref={electrical?.printHref ?? null}
                        pack={electrical?.printHref && filesPageId ? { pageId: filesPageId, printHref: `${electrical.printHref}?view=pack` } : null}
                        onPlaceArrayLayout={placeArrayLayout}
                        lineStyle={{ value: lineStyle.style, changeable: lineStyle.conductors === 0, onChange: changeLineStyle }}
                        layoutStrings={layoutStrings}
                        layout={{
                            onChange: changeLayout,
                            onAssign: assignLayoutModules,
                            onApplyFacing: applyLayoutFacing,
                        }}
                        plan={{
                            scale: scale.unitsPerMetre,
                            onScaleChange: changeScale,
                            measureToolActive,
                            onMeasureTool: toggleMeasureTool,
                            measuredUnits: measure.done ? measuredUnits : null,
                            onSetScaleFromLine: setScaleFromLine,
                            onCancelMeasure: () => setMeasure({ line: null, done: false }),
                            underlays: underlays.count,
                            underlaysLocked: underlays.locked,
                            onLockUnderlays: lockUnderlays,
                            onAddUnderlay: takesImages ? (list: File[]) => void placeImages(list) : null,
                        }}
                    />
                )}
            </div>
            {dialog?.kind === 'add' && <AddWorkItemDialog room={room} onPlace={(ids) => void placeItems(ids)} onClose={() => setDialog(null)} />}
            {dialog?.kind === 'link' && <LinkWorkItemDialog onLink={(id) => linkSymbol(dialog.shapeId, id)} onClose={() => setDialog(null)} />}
            {dialog?.kind === 'create' && items && (
                <CreateWorkItemsDialog
                    pageId={items.pageId}
                    projectId={items.projectId}
                    shapes={dialog.shapes}
                    description={canvasKind === 'electricalDesign' ? tItems('createDescriptionElectrical') : undefined}
                    room={room}
                    onCreated={onCreated}
                    onClose={() => setDialog(null)}
                />
            )}
            {dialog?.kind === 'dependency' && from?.access === 'read' && to?.access === 'read' && (
                <AddDependencyDialog
                    from={{ id: from.id, key: from.key, title: from.title }}
                    to={{ id: to.id, key: to.key, title: to.title }}
                    onAdd={async (fromId, toId) => {
                        try {
                            await writes.addDependency(fromId, toId);
                            toast.success(tItems('dependencyAdded', { from: from.key, to: to.key }));
                            return null;
                        } catch (err) {
                            return err instanceof ApiClientError && err.reason ? err.reason : tItems('dependencyFailed');
                        }
                    }}
                    onClose={() => setDialog(null)}
                />
            )}
        </div>
    );
}
