/**
 * "Tidy up" on the editor (sub-phase 4.2d; `docs/canvas.md`, "Tidy up"; owner
 * decision 381): reads the shapes and connectors from the editor, lays each
 * group out with `computeAutoLayout` and moves the shapes in ONE editor batch
 * (one undo step, one change through the binding, so the person's own edit in
 * their own session).
 *
 *   - The groups: the shapes directly on the canvas, and each frame's
 *     children, laid out inside their frame (a frame moves with its
 *     group and keeps its children where it puts them). The deepest
 *     groups go first: a frame grows to hold its tidied children and
 *     never shrinks (owner decision 522, `fitFrameToChildren`), and is
 *     then laid out in its own parent at its new size.
 *   - The scope: the selection when it holds two shapes or more (each
 *     selected shape in its own group), else the whole canvas.
 *   - The nodes: every shape but a connector, (4.6a) a conductor or (4.6e)
 *     a locked shape, such as an electrical design's underlay; each
 *     follows its ends (tldraw redraws a bound arrow, the terminal binding
 *     moves a conductor's bound end), and an unbound one stays where it is.
 *   - The edges: each connector or conductor bound at both ends, from its
 *     start to its end, lifted to the shapes of the group that hold those
 *     ends.
 *
 * Loaded with `import()` by the editor, so it and dagre are in no first load.
 * It never imports tldraw (`tests/guards/canvas-editor-single-seam.test.ts`):
 * the editor is typed by what it reads.
 *
 * Adapted from inflect-compliance (`src/components/processes/tldraw/auto-layout-host.ts`
 * at 5528464, BUSL-1.1; PROVENANCE.md): reading the shapes and bindings off
 * the editor, the two-shape minimum of a selection and one `updateShapes`
 * are inflect's; the process-node and process-edge types, the force layout
 * and the engine-free xyflow shapes are not taken, and the frames' own
 * layouts and growth are Islestone's.
 */
import { computeAutoLayout, fitFrameToChildren, type AutoLayoutDirection, type LayoutEdge, type LayoutNode } from '@/lib/canvas/auto-layout';
import { CONDUCTOR_SHAPE_TYPE, TERMINAL_BINDING_TYPE } from '@/lib/electrical/spec';

/** The line shapes that join two others, each with the binding that holds its ends and the prop naming the end. */
const LINES: Readonly<Record<string, { binding: 'arrow' | typeof TERMINAL_BINDING_TYPE; end: 'terminal' | 'end' }>> = {
    arrow: { binding: 'arrow', end: 'terminal' },
    [CONDUCTOR_SHAPE_TYPE]: { binding: TERMINAL_BINDING_TYPE, end: 'end' },
};
const isLine = (s: { type: string }): boolean => Object.prototype.hasOwnProperty.call(LINES, s.type);

interface ShapeLike {
    id: string;
    type: string;
    x: number;
    y: number;
    parentId: string;
    /** A locked shape (4.6e: an underlay) is never tidied: it neither moves nor counts. */
    isLocked?: boolean;
    /** A frame's own size (`props.w`, `props.h`); other shapes are read by their bounds. */
    props?: { w?: number; h?: number };
}
interface BindingLike {
    fromId: string;
    toId: string;
    props: { terminal?: unknown; end?: unknown };
}
/** The editor, as far as "Tidy up" reads and writes it. */
export interface LayoutEditorLike {
    getCurrentPageShapes(): ShapeLike[];
    getSelectedShapes(): ShapeLike[];
    getShapePageBounds(id: never): { w: number; h: number } | undefined;
    getBindingsFromShape(shape: never, type: 'arrow' | typeof TERMINAL_BINDING_TYPE): BindingLike[];
    markHistoryStoppingPoint(name?: string): unknown;
    run(fn: () => void): unknown;
    updateShapes(partials: never): unknown;
}

export type TidyUpScope = 'selection' | 'canvas';

/** The selection's shapes to tidy, or the whole canvas when fewer than two are selected (not connectors). */
export function tidyUpScope(editor: LayoutEditorLike): TidyUpScope {
    return editor.getSelectedShapes().filter((s) => !isLine(s) && s.isLocked !== true).length >= 2 ? 'selection' : 'canvas';
}

/** Lay out the canvas or the selection (module docblock); answers how many shapes moved or grew. */
export function runTidyUp(editor: LayoutEditorLike, direction: AutoLayoutDirection): number {
    const all = editor.getCurrentPageShapes();
    const byId = new Map(all.map((s) => [s.id, s] as const));
    const scope = tidyUpScope(editor);
    const chosen = new Set((scope === 'selection' ? editor.getSelectedShapes() : all).filter((s) => !isLine(s) && s.isLocked !== true).map((s) => s.id));

    // The groups: each parent's chosen children.
    const groups = new Map<string, ShapeLike[]>();
    for (const shape of all) {
        if (!chosen.has(shape.id)) continue;
        const list = groups.get(shape.parentId) ?? [];
        list.push(shape);
        groups.set(shape.parentId, list);
    }
    /** The shape of `parentId`'s group holding `id` (itself or an ancestor), or `null`. */
    const holder = (id: string, parentId: string): string | null => {
        for (let s = byId.get(id); s; s = byId.get(s.parentId)) {
            if (s.parentId === parentId) return s.id;
        }
        return null;
    };
    /** How many shapes stand above `id` (the page is 0). */
    const depth = (id: string): number => {
        let n = 0;
        for (let s = byId.get(id); s; s = byId.get(s.parentId)) n += 1;
        return n;
    };
    const connectors = all
        .filter(isLine)
        .map((line) => {
            const kind = LINES[line.type]!;
            const ends = editor.getBindingsFromShape(line as never, kind.binding);
            const start = ends.find((b) => b.props[kind.end] === 'start')?.toId;
            const end = ends.find((b) => b.props[kind.end] === 'end')?.toId;
            return start && end ? { start, end } : null;
        })
        .filter((c): c is { start: string; end: string } => c !== null);

    /** Every change by shape id: a new position, a frame's new size, or both. */
    const updates = new Map<string, { id: string; type: string; x?: number; y?: number; props?: { w: number; h: number } }>();
    const grown = new Map<string, { w: number; h: number }>();
    const sizeOf = (s: ShapeLike): { w: number; h: number } => {
        const g = grown.get(s.id);
        if (g) return g;
        const bounds = editor.getShapePageBounds(s.id as never);
        return { w: bounds?.w ?? 0, h: bounds?.h ?? 0 };
    };
    const at = (s: ShapeLike) => {
        const u = updates.get(s.id);
        return { x: u?.x ?? s.x, y: u?.y ?? s.y };
    };
    // The deepest groups first, so a frame grown for its children is laid out in its parent at its new size.
    const ordered = [...groups].sort((a, b) => depth(b[0]) - depth(a[0]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    for (const [parentId, shapes] of ordered) {
        if (shapes.length < 2) continue;
        const nodes: LayoutNode[] = shapes.map((s) => ({ id: s.id, x: s.x, y: s.y, ...sizeOf(s) }));
        const members = new Set(shapes.map((s) => s.id));
        const edges: LayoutEdge[] = [];
        for (const c of connectors) {
            const source = holder(c.start, parentId);
            const target = holder(c.end, parentId);
            if (source && target && members.has(source) && members.has(target)) edges.push({ source, target });
        }
        const placed = computeAutoLayout(nodes, edges, direction);
        const parent = byId.get(parentId);
        let shift = { dx: 0, dy: 0 };
        if (parent?.type === 'frame' && placed.size > 0) {
            // The frame grows to hold its tidied children and never shrinks (decision 522).
            const tidied = nodes.map((n) => ({ ...n, ...(placed.get(n.id) ?? {}) }));
            const others = all
                .filter((s) => s.parentId === parentId && !isLine(s) && !members.has(s.id))
                .map((s) => ({ id: s.id, ...at(s), ...sizeOf(s) }));
            const frameSize = { w: parent.props?.w ?? sizeOf(parent).w, h: parent.props?.h ?? sizeOf(parent).h };
            const fit = fitFrameToChildren(frameSize, tidied, others);
            shift = { dx: fit.dx, dy: fit.dy };
            if (fit.w !== frameSize.w || fit.h !== frameSize.h) {
                grown.set(parent.id, { w: fit.w, h: fit.h });
                updates.set(parent.id, { ...updates.get(parent.id), id: parent.id, type: parent.type, props: { w: fit.w, h: fit.h } });
            }
        }
        for (const [id, p] of placed) {
            const shape = byId.get(id)!;
            const x = p.x + shift.dx;
            const y = p.y + shift.dy;
            if (Math.abs(shape.x - x) < 0.5 && Math.abs(shape.y - y) < 0.5) continue;
            updates.set(id, { ...updates.get(id), id, type: shape.type, x, y });
        }
    }
    if (updates.size > 0) {
        // A stopping point first, so one undo takes back exactly the tidy (tldraw undoes to the last mark).
        editor.markHistoryStoppingPoint('tidy-up');
        editor.run(() => editor.updateShapes([...updates.values()] as never));
    }
    return updates.size;
}
