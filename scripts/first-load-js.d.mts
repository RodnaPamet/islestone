// Types for scripts/first-load-js.mjs, so TypeScript tests can import it
// (tsconfig has allowJs off). This file declares the module's exports and
// nothing else; the behaviour lives in the .mjs and its tests.

export declare const GROWTH_ALLOWED_BYTES: number;
export declare const TLDRAW_MARKER: string;
export interface RouteFirstLoad {
    files: number;
    bytes: number;
    gzip: number;
    tldraw: boolean;
}
export declare function measure(nextDir: string): Record<string, RouteFirstLoad>;
export declare function compare(
    measured: Record<string, RouteFirstLoad>,
    recorded: Record<string, { gzip: number; bytes?: number }>,
): { problems: string[]; notes: string[] };
