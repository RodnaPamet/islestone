/**
 * "Tidy up": a canvas's layered layout through dagre (sub-phase 4.2d;
 * `docs/canvas.md`, "Tidy up"; owner decision 381: dagre only, elk not
 * taken; left to right or top to bottom; the selection or the whole canvas).
 *
 * `computeAutoLayout` takes one group of shapes (the shapes directly on the
 * canvas, or a frame's children; the host lays out each group separately, so
 * a frame's children stay inside it) and the connectors among them, and
 * answers each shape's new top-left. The group's centroid is kept, always:
 * a tidied group stays where the person was looking instead of moving to the
 * origin of its own graph. Fewer than two shapes are left where they are.
 *
 * `fitFrameToChildren` then keeps a frame's tidied children inside it (owner
 * decision 522): the frame grows to hold them with `FRAME_PADDING` and never
 * shrinks or moves; a tidied group that would start before the frame's left
 * or top edge is moved right or down to start at the padding.
 *
 * The input types are structural: no tldraw, so this module is pure,
 * client-safe and unit-tested; `src/components/canvas/auto-layout-host.ts`
 * reads them from the editor. dagre reaches the browser only when a person
 * tidies up: the host is loaded with `import()` from the editor.
 *
 * Adapted from inflect-compliance (`src/lib/processes/canvas-auto-layout.ts`
 * at 5528464, BUSL-1.1; PROVENANCE.md): the dagre graph, its spacing and
 * margins, the centre-to-top-left conversion and the centroid rule are
 * inflect's; the force-directed (elkjs) branch, the annotation and group
 * kinds and the xyflow node shape are not taken, and the centroid is kept
 * for a whole canvas too.
 */
import dagre from '@dagrejs/dagre';

/** A shape to place: its id, top-left and size. */
export interface LayoutNode {
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
}

/** A connector between two shapes of the group (start to end). */
export interface LayoutEdge {
    source: string;
    target: string;
}

export type AutoLayoutDirection = 'LR' | 'TB';

/** Between layers and between shapes in a layer (inflect's values). */
export const LAYOUT_RANKSEP = 80;
export const LAYOUT_NODESEP = 48;
/** A size the host could not read (inflect's default node). */
const FALLBACK = { w: 220, h: 80 };

const finite = (n: number, fallback: number) => (Number.isFinite(n) && n > 0 ? n : fallback);

/** New top-left positions by shape id (module docblock); empty for fewer than two shapes. */
export function computeAutoLayout(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[], direction: AutoLayoutDirection): Map<string, { x: number; y: number }> {
    const out = new Map<string, { x: number; y: number }>();
    if (nodes.length < 2) return out;
    const g = new dagre.graphlib.Graph();
    g.setGraph({ rankdir: direction, ranksep: LAYOUT_RANKSEP, nodesep: LAYOUT_NODESEP, marginx: 32, marginy: 32 });
    g.setDefaultEdgeLabel(() => ({}));
    const ids = new Set<string>();
    // Sorted ids: the same canvas lays out the same way whatever the store's order.
    for (const node of [...nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
        g.setNode(node.id, { width: finite(node.w, FALLBACK.w), height: finite(node.h, FALLBACK.h) });
        ids.add(node.id);
    }
    for (const edge of edges) {
        if (edge.source !== edge.target && ids.has(edge.source) && ids.has(edge.target)) g.setEdge(edge.source, edge.target);
    }
    dagre.layout(g);
    for (const id of ids) {
        const p = g.node(id) as { x: number; y: number; width: number; height: number } | undefined;
        if (!p) continue;
        // dagre answers centres; a shape is placed by its top-left.
        out.set(id, { x: p.x - p.width / 2, y: p.y - p.height / 2 });
    }
    // Keep the group's centroid where it was.
    let bx = 0;
    let by = 0;
    let ax = 0;
    let ay = 0;
    for (const node of nodes) {
        const p = out.get(node.id);
        if (!p) continue;
        bx += node.x;
        by += node.y;
        ax += p.x;
        ay += p.y;
    }
    const n = out.size;
    if (n > 0) {
        const dx = (bx - ax) / n;
        const dy = (by - ay) / n;
        for (const [id, p] of out) out.set(id, { x: p.x + dx, y: p.y + dy });
    }
    return out;
}

/** Room left between a frame's edge and the children a tidy puts in it (decision 522). */
export const FRAME_PADDING = 24;

/** A frame's size after a tidy, and how far its tidied children move to start inside it. */
export interface FrameFit {
    w: number;
    h: number;
    dx: number;
    dy: number;
}

/**
 * Keep a frame's tidied children inside it (module docblock; decision 522).
 * `tidied` are the children the tidy placed, `others` the frame's children it
 * left where they are, all in the frame's own coordinates. The tidied group
 * moves right (down) only when it would start left of (above) the frame's
 * edge, to start at the padding; the frame then grows to the right and down
 * to hold every child with the padding, and a frame already large enough
 * keeps its size.
 */
export function fitFrameToChildren(frame: { w: number; h: number }, tidied: readonly LayoutNode[], others: readonly LayoutNode[] = []): FrameFit {
    const w0 = finite(frame.w, 0);
    const h0 = finite(frame.h, 0);
    if (tidied.length === 0) return { w: w0, h: h0, dx: 0, dy: 0 };
    const minX = Math.min(...tidied.map((n) => n.x));
    const minY = Math.min(...tidied.map((n) => n.y));
    const dx = minX < 0 ? FRAME_PADDING - minX : 0;
    const dy = minY < 0 ? FRAME_PADDING - minY : 0;
    let right = 0;
    let bottom = 0;
    for (const n of tidied) {
        right = Math.max(right, n.x + dx + finite(n.w, 0));
        bottom = Math.max(bottom, n.y + dy + finite(n.h, 0));
    }
    for (const n of others) {
        right = Math.max(right, n.x + finite(n.w, 0));
        bottom = Math.max(bottom, n.y + finite(n.h, 0));
    }
    return {
        w: right > w0 ? right + FRAME_PADDING : w0,
        h: bottom > h0 ? bottom + FRAME_PADDING : h0,
        dx,
        dy,
    };
}
