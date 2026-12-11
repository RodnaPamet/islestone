/**
 * The electrical design canvas's tldraw parts (sub-phase 4.6a; owner
 * decisions 401 to 404 and 411; `docs/electrical.md`; the 4.6 map's
 * "Shapes and validation", "Terminals" and "Conductors and their binding"):
 *
 *   - `ElectricalShapeUtil` (`islestone-electrical`): one symbol, drawn by
 *     `ElectricalSymbolGlyph` in the box its spec gives it; never resized or
 *     edited in place; turned a quarter at a time (the inspector's "Turn"),
 *     so its terminals stay on the grid a single-line diagram is drawn on.
 *   - `ConductorShapeUtil` (`islestone-conductor`): a line between two
 *     handles, straight or orthogonal; a dragged end joins the nearest
 *     terminal within `TERMINAL_JOIN_RADIUS` and is bound to it.
 *   - `TerminalBindingUtil` (`islestone-terminal`): a conductor end held on
 *     one terminal of one symbol. Moving, turning or changing the symbol
 *     moves the end with it; a terminal the symbol no longer has (fewer
 *     inputs) lets the end go; deleting the symbol leaves the conductor.
 *   - `ConductorTool`: press on a terminal (or anywhere) and drag to draw a
 *     conductor, as tldraw's own line tool does.
 *   - `TitleBlockShapeUtil` (`islestone-title-block`, 4.6d, decision 408):
 *     the drawing's project, site, designer, revision and date in a fixed
 *     box, edited in the inspector, never in place, never resized.
 *
 * Since 4.6d a symbol linked to a work item (decision 409) shows the item's
 * key under its box, read as this reader may see it (`LinkedItemKey`, the
 * canvas's refs read); an item the reader cannot see shows nothing. An
 * export draws the key the editor last read (`parts.exportKey`).
 *
 * Every prop is validated by the spec's generated validators (the same
 * table the canvas schema's Zod side is built from), so what tldraw accepts
 * is what Islestone's schema accepts, and the binding in
 * `src/lib/canvas/yjs-binding.ts` parses every record again on both sides.
 *
 * tldraw's runtime is handed in by `CanvasEditor.tsx`, the one door to
 * tldraw (`tests/guards/canvas-editor-single-seam.test.ts`): this module
 * imports tldraw's types only, and is reached only from the editor's own
 * chunk. Written fresh for Islestone; the line tool's two states follow
 * tldraw 3.15.6's `LineShapeTool` (pattern only, `PROVENANCE.md`).
 */
import type * as TL from 'tldraw';

import {
    TITLE_BLOCK_FIELDS,
    TITLE_BLOCK_SHAPE_PROPS,
    TITLE_BLOCK_SHAPE_TYPE,
    TITLE_BLOCK_SIZE,
    defaultTitleBlockProps,
    type TitleBlockField,
    type TitleBlockShapeProps,
    CONDUCTOR_SHAPE_PROPS,
    CONDUCTOR_SHAPE_TYPE,
    defaultConductorProps,
    defaultElectricalProps,
    ELECTRICAL_SHAPE_PROPS,
    ELECTRICAL_SHAPE_TYPE,
    electricalSize,
    electricalTerminals,
    TERMINAL_BINDING_PROPS,
    TERMINAL_BINDING_TYPE,
    TERMINAL_JOIN_RADIUS,
    type ConductorShapeProps,
    type ElectricalShapeProps,
    type TerminalBindingProps,
    type TerminalSystem,
} from '@/lib/electrical/spec';
import { conductorPath, type Point } from '@/lib/electrical/geometry';

import { LinkedItemKey } from './LinkedItem';
import { ElectricalSymbolGlyph } from './symbols';

/** The conductor tool's id (the palette's "Conductor" button selects it). */
export const CONDUCTOR_TOOL_ID = 'islestone-conductor';

export type ElectricalShape = TL.TLBaseShape<typeof ELECTRICAL_SHAPE_TYPE, ElectricalShapeProps>;
export type ConductorShape = TL.TLBaseShape<typeof CONDUCTOR_SHAPE_TYPE, ConductorShapeProps>;
export type TerminalBinding = TL.TLBaseBinding<typeof TERMINAL_BINDING_TYPE, TerminalBindingProps>;
export type TitleBlockShape = TL.TLBaseShape<typeof TITLE_BLOCK_SHAPE_TYPE, TitleBlockShapeProps>;

/**
 * What the editor hands the shapes beyond tldraw's runtime (4.6d): the title
 * block's field names in the reader's language, and the key an exported
 * linked symbol shows (an export's render has none of the editor's
 * providers, so both are read from the editor's latest answers).
 */
export interface ElectricalCanvasParts {
    titleBlockLabels: () => Record<TitleBlockField, string>;
    exportKey: (workItemId: string) => string | null;
}
type ConductorEnd = 'start' | 'end';

/** The parts of tldraw's runtime these utils are built on, handed in by the editor. */
export interface ElectricalTldrawRuntime {
    ShapeUtil: typeof TL.ShapeUtil;
    BindingUtil: typeof TL.BindingUtil;
    StateNode: typeof TL.StateNode;
    Rectangle2d: typeof TL.Rectangle2d;
    Polyline2d: typeof TL.Polyline2d;
    SVGContainer: typeof TL.SVGContainer;
    Vec: typeof TL.Vec;
    createShapeId: typeof TL.createShapeId;
    createBindingId: typeof TL.createBindingId;
}

const SAME = 1e-6;
const samePoint = (a: Point, b: Point) => Math.abs(a.x - b.x) < SAME && Math.abs(a.y - b.y) < SAME;
const isSymbol = (shape: TL.TLShape | undefined): shape is ElectricalShape => !!shape && shape.type === ELECTRICAL_SHAPE_TYPE;
const isConductor = (shape: TL.TLShape | undefined): shape is ConductorShape => !!shape && shape.type === CONDUCTOR_SHAPE_TYPE;

/** A terminal's point on the canvas, through the symbol's page transform (a frame's child too); `null` when it has none. */
export function terminalOnPage(editor: TL.Editor, symbol: ElectricalShape, terminalId: string): Point | null {
    const terminal = electricalTerminals(symbol.props).find((t) => t.id === terminalId);
    if (!terminal) return null;
    const { w, h } = electricalSize(symbol.props);
    const transform = editor.getShapePageTransform(symbol);
    if (!transform) return null;
    const p = transform.applyToPoint({ x: terminal.x * w, y: terminal.y * h });
    return { x: p.x, y: p.y };
}

/** The terminal nearest a point on the canvas within the join radius (the earlier symbol, then terminal, on a tie). */
export function nearestTerminalOnPage(
    editor: TL.Editor,
    page: Point,
    radius: number = TERMINAL_JOIN_RADIUS,
): { symbol: ElectricalShape; terminalId: string; system: TerminalSystem; page: Point } | null {
    let best: { symbol: ElectricalShape; terminalId: string; system: TerminalSystem; page: Point; distance: number } | null = null;
    for (const shape of editor.getCurrentPageShapesSorted()) {
        if (!isSymbol(shape)) continue;
        for (const terminal of electricalTerminals(shape.props)) {
            const at = terminalOnPage(editor, shape, terminal.id);
            if (!at) continue;
            const distance = Math.hypot(at.x - page.x, at.y - page.y);
            if (distance <= radius && (!best || distance < best.distance)) best = { symbol: shape, terminalId: terminal.id, system: terminal.system, page: at, distance };
        }
    }
    return best ? { symbol: best.symbol, terminalId: best.terminalId, system: best.system, page: best.page } : null;
}

/** A conductor end's point on the canvas. */
function endOnPage(editor: TL.Editor, conductor: ConductorShape, end: ConductorEnd): Point | null {
    const transform = editor.getShapePageTransform(conductor);
    if (!transform) return null;
    const p = transform.applyToPoint(conductor.props[end]);
    return { x: p.x, y: p.y };
}

/**
 * Bind (or unbind) one end of a conductor to the terminal it sits on: any
 * binding that end had goes, and a terminal within the join radius takes it,
 * the end moved exactly onto it. The first end bound gives the conductor the
 * terminal's system (what it carries) when the other end is free.
 */
export function bindConductorEnd(editor: TL.Editor, runtime: Pick<ElectricalTldrawRuntime, 'createBindingId'>, conductorId: TL.TLShapeId, end: ConductorEnd): void {
    const conductor = editor.getShape(conductorId);
    if (!isConductor(conductor)) return;
    const old = editor.getBindingsFromShape<TerminalBinding>(conductor, TERMINAL_BINDING_TYPE).filter((b) => b.props.end === end);
    if (old.length > 0) editor.deleteBindings(old.map((b) => b.id));
    const page = endOnPage(editor, conductor, end);
    const hit = page ? nearestTerminalOnPage(editor, page) : null;
    if (!hit) return;
    const local = editor.getPointInShapeSpace(conductor, hit.page);
    const other = editor.getBindingsFromShape<TerminalBinding>(conductor, TERMINAL_BINDING_TYPE).some((b) => b.props.end !== end);
    const props: Partial<ConductorShapeProps> = { [end]: { x: local.x, y: local.y } };
    if (!other) props.system = hit.system;
    editor.updateShape<ConductorShape>({ id: conductor.id, type: CONDUCTOR_SHAPE_TYPE, props });
    editor.createBinding<TerminalBinding>({
        id: runtime.createBindingId(),
        type: TERMINAL_BINDING_TYPE,
        fromId: conductor.id,
        toId: hit.symbol.id,
        props: { end, terminalId: hit.terminalId },
    });
}

/**
 * What a conductor takes part in (tldraw asks both shapes' utils before it
 * creates a binding): its own ends' terminal bindings, and nothing else, so
 * an arrow never binds to it. Until 4.6c the util refused every binding, so
 * tldraw dropped each terminal binding the starter or a dragged end made and
 * no conductor was ever joined in a live editor (the checks found it).
 */
export function conductorCanBind({ fromShapeType, bindingType }: Pick<TL.TLShapeUtilCanBindOpts, 'fromShapeType' | 'bindingType'>): boolean {
    return bindingType === TERMINAL_BINDING_TYPE && fromShapeType === CONDUCTOR_SHAPE_TYPE;
}

/** The designation drawn beside a symbol (above its box) or a conductor (at its middle). */
function Designation({ x, y, text, anchor = 'start' }: { x: number; y: number; text: string; anchor?: 'start' | 'middle' }) {
    if (!text) return null;
    return (
        <text x={x} y={y} fontSize={11} fontWeight={600} fill="currentColor" textAnchor={anchor} fontFamily="inherit">
            {text}
        </text>
    );
}

const SYSTEM_DASH: Record<TerminalSystem, string | undefined> = { DC: undefined, AC1: undefined, AC3: undefined, PE: '6 4', DATA: '2 4' };

function ConductorPath({ props }: { props: ConductorShapeProps }) {
    const points = conductorPath(props.start, props.end, props.route);
    const d = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');
    const mid = points[Math.floor((points.length - 1) / 2)]!;
    const next = points[Math.floor((points.length - 1) / 2) + 1] ?? mid;
    return (
        <g data-conductor-system={props.system} data-route={props.route}>
            <path d={d} fill="none" stroke="currentColor" strokeWidth={props.system === 'AC3' ? 3 : 2} strokeDasharray={SYSTEM_DASH[props.system]} strokeLinecap="round" strokeLinejoin="round" />
            <Designation x={(mid.x + next.x) / 2 + 6} y={(mid.y + next.y) / 2 - 4} text={props.designation} />
        </g>
    );
}

const TITLE_BLOCK_ROW = TITLE_BLOCK_SIZE.h / TITLE_BLOCK_FIELDS.length;
const TITLE_BLOCK_LABEL_WIDTH = 96;
/** At most this many characters a value shows; the inspector holds the whole text. */
const TITLE_BLOCK_SHOWN = 40;

/** The title block's face: a ruled box, one row a field, its name on the left and its value beside it. */
export function TitleBlockFace({ props, labels }: { props: TitleBlockShapeProps; labels: Record<TitleBlockField, string> }) {
    const { w, h } = TITLE_BLOCK_SIZE;
    return (
        <g data-title-block="">
            <rect width={w} height={h} fill="var(--color-background, #ffffff)" stroke="currentColor" strokeWidth={1.5} />
            <line x1={TITLE_BLOCK_LABEL_WIDTH} y1={0} x2={TITLE_BLOCK_LABEL_WIDTH} y2={h} stroke="currentColor" strokeWidth={1} />
            {TITLE_BLOCK_FIELDS.map((field, i) => {
                const value = props[field] ?? '';
                const shown = value.length > TITLE_BLOCK_SHOWN ? `${value.slice(0, TITLE_BLOCK_SHOWN - 1)}…` : value;
                const y = i * TITLE_BLOCK_ROW;
                return (
                    <g key={field}>
                        {i > 0 && <line x1={0} y1={y} x2={w} y2={y} stroke="currentColor" strokeWidth={1} />}
                        <text x={8} y={y + TITLE_BLOCK_ROW / 2 + 4} fontSize={11} fill="currentColor" fontFamily="inherit">
                            {labels[field]}
                        </text>
                        <text x={TITLE_BLOCK_LABEL_WIDTH + 8} y={y + TITLE_BLOCK_ROW / 2 + 4} fontSize={field === 'project' ? 13 : 12} fontWeight={field === 'project' ? 600 : 400} fill="currentColor" fontFamily="inherit">
                            {shown}
                        </text>
                    </g>
                );
            })}
        </g>
    );
}

/** The shape and binding utils and the tool, built on tldraw's runtime. */
export function createElectricalTldraw(tl: ElectricalTldrawRuntime, parts: ElectricalCanvasParts) {
    class ElectricalShapeUtil extends tl.ShapeUtil<ElectricalShape> {
        static override type = ELECTRICAL_SHAPE_TYPE;
        static override props = ELECTRICAL_SHAPE_PROPS as unknown as TL.RecordProps<ElectricalShape>;
        override canEdit() {
            return false;
        }
        override canResize() {
            return false;
        }
        override hideResizeHandles() {
            return true;
        }
        override hideRotateHandle() {
            return true;
        }
        override isAspectRatioLocked() {
            return true;
        }
        override getDefaultProps(): ElectricalShapeProps {
            return defaultElectricalProps('pv-module');
        }
        override getGeometry(shape: ElectricalShape) {
            const { w, h } = electricalSize(shape.props);
            return new tl.Rectangle2d({ width: w, height: h, isFilled: true });
        }
        override component(shape: ElectricalShape) {
            return (
                <tl.SVGContainer style={{ color: 'var(--color-text-1)', overflow: 'visible' }}>
                    <ElectricalSymbolGlyph props={shape.props} />
                    <Designation x={0} y={-4} text={shape.props.designation} />
                    {shape.props.workItemId && <LinkedItemKey workItemId={shape.props.workItemId} x={0} y={electricalSize(shape.props).h + 13} />}
                </tl.SVGContainer>
            );
        }
        override indicator(shape: ElectricalShape) {
            const { w, h } = electricalSize(shape.props);
            return <rect width={w} height={h} rx={2} ry={2} />;
        }
        /** The exported symbol (PNG and SVG, 4.2d's export): its drawing and designation, no terminals' circles. */
        override toSvg(shape: ElectricalShape) {
            return (
                <g style={{ color: 'var(--color-text-1, #1d1d1d)' }}>
                    <ElectricalSymbolGlyph props={shape.props} terminals={false} />
                    <Designation x={0} y={-4} text={shape.props.designation} />
                    {shape.props.workItemId && <Designation x={0} y={electricalSize(shape.props).h + 13} text={parts.exportKey(shape.props.workItemId) ?? ''} />}
                </g>
            );
        }
    }

    class ConductorShapeUtil extends tl.ShapeUtil<ConductorShape> {
        static override type = CONDUCTOR_SHAPE_TYPE;
        static override props = CONDUCTOR_SHAPE_PROPS as unknown as TL.RecordProps<ConductorShape>;
        override canEdit() {
            return false;
        }
        override canResize() {
            return false;
        }
        override canBind(opts: TL.TLShapeUtilCanBindOpts) {
            return conductorCanBind(opts);
        }
        override hideResizeHandles() {
            return true;
        }
        override hideRotateHandle() {
            return true;
        }
        override hideSelectionBoundsBg() {
            return true;
        }
        override hideSelectionBoundsFg() {
            return true;
        }
        override getDefaultProps(): ConductorShapeProps {
            return defaultConductorProps();
        }
        override getGeometry(shape: ConductorShape) {
            const points = conductorPath(shape.props.start, shape.props.end, shape.props.route).map((p) => new tl.Vec(p.x, p.y));
            if (points.length < 2 || samePoint(points[0]!, points[points.length - 1]!)) {
                return new tl.Rectangle2d({ x: shape.props.start.x - 1, y: shape.props.start.y - 1, width: 2, height: 2, isFilled: true });
            }
            return new tl.Polyline2d({ points });
        }
        override getHandles(shape: ConductorShape): TL.TLHandle[] {
            return [
                { id: 'start', type: 'vertex', index: 'a1' as TL.IndexKey, x: shape.props.start.x, y: shape.props.start.y, canSnap: true },
                { id: 'end', type: 'vertex', index: 'a2' as TL.IndexKey, x: shape.props.end.x, y: shape.props.end.y, canSnap: true },
            ];
        }
        /** A dragged end follows the pointer, and joins the nearest terminal within the radius. */
        override onHandleDrag(shape: ConductorShape, { handle }: TL.TLHandleDragInfo<ConductorShape>) {
            const end = handle.id === 'start' ? 'start' : 'end';
            let point: Point = { x: handle.x, y: handle.y };
            const transform = this.editor.getShapePageTransform(shape);
            if (transform) {
                const page = transform.applyToPoint(point);
                const hit = nearestTerminalOnPage(this.editor, { x: page.x, y: page.y });
                if (hit) {
                    const local = this.editor.getPointInShapeSpace(shape, hit.page);
                    point = { x: local.x, y: local.y };
                }
            }
            return { id: shape.id, type: shape.type, props: { [end]: point } };
        }
        /** A dropped end is bound to the terminal it sits on, or to nothing. */
        override onHandleDragEnd(shape: ConductorShape, { handle }: TL.TLHandleDragInfo<ConductorShape>) {
            bindConductorEnd(this.editor, tl, shape.id, handle.id === 'start' ? 'start' : 'end');
            return undefined;
        }
        override component(shape: ConductorShape) {
            return (
                <tl.SVGContainer style={{ color: 'var(--color-text-1)', overflow: 'visible' }}>
                    <ConductorPath props={shape.props} />
                </tl.SVGContainer>
            );
        }
        override indicator(shape: ConductorShape) {
            const points = conductorPath(shape.props.start, shape.props.end, shape.props.route);
            return <path d={points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ')} />;
        }
        override toSvg(shape: ConductorShape) {
            return (
                <g style={{ color: 'var(--color-text-1, #1d1d1d)' }}>
                    <ConductorPath props={shape.props} />
                </g>
            );
        }
    }

    class TerminalBindingUtil extends tl.BindingUtil<TerminalBinding> {
        static override type = TERMINAL_BINDING_TYPE;
        static override props = TERMINAL_BINDING_PROPS as unknown as TL.RecordProps<TerminalBinding>;
        override getDefaultProps(): Partial<TerminalBindingProps> {
            return { end: 'start' };
        }
        /** Hold the bound end on its terminal; let it go when the symbol no longer has that terminal. */
        private hold(binding: TerminalBinding): void {
            const conductor = this.editor.getShape(binding.fromId);
            const symbol = this.editor.getShape(binding.toId);
            if (!isConductor(conductor) || !isSymbol(symbol)) return;
            const page = terminalOnPage(this.editor, symbol, binding.props.terminalId);
            if (!page) {
                this.editor.deleteBinding(binding.id);
                return;
            }
            const local = this.editor.getPointInShapeSpace(conductor, page);
            const at = { x: local.x, y: local.y };
            if (samePoint(at, conductor.props[binding.props.end])) return;
            this.editor.updateShape<ConductorShape>({ id: conductor.id, type: CONDUCTOR_SHAPE_TYPE, props: { [binding.props.end]: at } });
        }
        override onAfterCreate({ binding }: TL.BindingOnCreateOptions<TerminalBinding>): void {
            this.hold(binding);
        }
        override onAfterChangeToShape({ binding }: TL.BindingOnShapeChangeOptions<TerminalBinding>): void {
            this.hold(binding);
        }
        override onAfterChangeFromShape({ binding }: TL.BindingOnShapeChangeOptions<TerminalBinding>): void {
            this.hold(binding);
        }
    }

    class Idle extends tl.StateNode {
        static override id = 'idle';
        override onEnter() {
            this.editor.setCursor({ type: 'cross', rotation: 0 });
        }
        override onPointerDown() {
            this.parent.transition('pointing');
        }
        override onCancel() {
            this.editor.setCurrentTool('select');
        }
    }

    class Pointing extends tl.StateNode {
        static override id = 'pointing';
        private shapeId: TL.TLShapeId | null = null;
        private markId: string | undefined;
        override onEnter() {
            const at = this.editor.inputs.currentPagePoint;
            const snapped = nearestTerminalOnPage(this.editor, { x: at.x, y: at.y });
            const origin = snapped?.page ?? { x: at.x, y: at.y };
            const id = tl.createShapeId();
            this.markId = this.editor.markHistoryStoppingPoint(`creating_conductor:${id}`);
            this.editor.createShape<ConductorShape>({ id, type: CONDUCTOR_SHAPE_TYPE, x: origin.x, y: origin.y, props: defaultConductorProps({ x: 0, y: 0 }) });
            if (!this.editor.getShape(id)) {
                this.cancel();
                return;
            }
            this.shapeId = id;
            bindConductorEnd(this.editor, tl, id, 'start');
            this.editor.select(id);
        }
        override onPointerMove() {
            const shape = this.shapeId ? this.editor.getShape<ConductorShape>(this.shapeId) : undefined;
            if (!shape || !this.editor.inputs.isDragging) return;
            const handle = this.editor.getShapeHandles(shape)?.find((h) => h.id === 'end');
            if (!handle) return;
            this.editor.setCurrentTool('select.dragging_handle', {
                shape,
                isCreating: true,
                creatingMarkId: this.markId,
                handle,
                onInteractionEnd: CONDUCTOR_TOOL_ID,
            });
        }
        /** A press with no drag makes no conductor. */
        override onPointerUp() {
            this.cancel();
        }
        override onCancel() {
            this.cancel();
        }
        override onInterrupt() {
            this.cancel();
        }
        private cancel() {
            if (this.markId) this.editor.bailToMark(this.markId);
            this.shapeId = null;
            this.parent.transition('idle');
        }
    }

    class ConductorTool extends tl.StateNode {
        static override id = CONDUCTOR_TOOL_ID;
        static override initial = 'idle';
        static override children(): TL.TLStateNodeConstructor[] {
            return [Idle, Pointing];
        }
        override shapeType = CONDUCTOR_SHAPE_TYPE;
    }

    class TitleBlockShapeUtil extends tl.ShapeUtil<TitleBlockShape> {
        static override type = TITLE_BLOCK_SHAPE_TYPE;
        static override props = TITLE_BLOCK_SHAPE_PROPS as unknown as TL.RecordProps<TitleBlockShape>;
        override canEdit() {
            return false;
        }
        override canResize() {
            return false;
        }
        override hideResizeHandles() {
            return true;
        }
        override hideRotateHandle() {
            return true;
        }
        override getDefaultProps(): TitleBlockShapeProps {
            return defaultTitleBlockProps();
        }
        override getGeometry() {
            return new tl.Rectangle2d({ width: TITLE_BLOCK_SIZE.w, height: TITLE_BLOCK_SIZE.h, isFilled: true });
        }
        override component(shape: TitleBlockShape) {
            return (
                <tl.SVGContainer style={{ color: 'var(--color-text-1)', overflow: 'visible' }}>
                    <TitleBlockFace props={shape.props} labels={parts.titleBlockLabels()} />
                </tl.SVGContainer>
            );
        }
        override indicator() {
            return <rect width={TITLE_BLOCK_SIZE.w} height={TITLE_BLOCK_SIZE.h} />;
        }
        override toSvg(shape: TitleBlockShape) {
            return (
                <g style={{ color: 'var(--color-text-1, #1d1d1d)' }}>
                    <TitleBlockFace props={shape.props} labels={parts.titleBlockLabels()} />
                </g>
            );
        }
    }

    return {
        shapeUtils: [ElectricalShapeUtil, ConductorShapeUtil, TitleBlockShapeUtil],
        bindingUtils: [TerminalBindingUtil],
        tools: [ConductorTool],
    };
}
