/**
 * A canvas's kind (sub-phase 4.6a; owner decision 401; ADR 0006 "Canvas
 * kind"): Whiteboard or Electrical design, fixed when the canvas is made.
 * Client-safe and free of the schema's validators, so a server module that
 * only needs the name (the collaboration usecases, the page reads) does not
 * load the whole allowlist. `schema.ts` re-exports it.
 *
 * Written fresh for Islestone.
 */

export const CANVAS_KINDS = ['whiteboard', 'electricalDesign'] as const;
export type CanvasKind = (typeof CANVAS_KINDS)[number];

/** `Page.canvasKind` as the schema names it; a canvas with none stored is a whiteboard. */
export function canvasKindOf(stored: 'WHITEBOARD' | 'ELECTRICAL_DESIGN' | null | undefined): CanvasKind {
    return stored === 'ELECTRICAL_DESIGN' ? 'electricalDesign' : 'whiteboard';
}
