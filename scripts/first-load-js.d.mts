// Types for scripts/first-load-js.mjs, so TypeScript tests can import it
// (tsconfig has allowJs off). This file declares the module's exports and
// nothing else; the behaviour lives in the .mjs and its tests.

export declare const GROWTH_ALLOWED_BYTES: number;
export declare const TLDRAW_MARKER: string;
export declare const REACT_FLOW_MARKER: string;
export interface RouteFirstLoad {
    files: number;
    bytes: number;
    gzip: number;
    tldraw: boolean;
    reactFlow: boolean;
}
export declare function measure(nextDir: string): Record<string, RouteFirstLoad>;
/** A record: a route's figures, or a `$`-prefixed note such as `$comment`. */
export type FirstLoadRecord = Record<string, { gzip: number; bytes?: number } | string>;
export declare function recordOf(measured: Record<string, RouteFirstLoad>, previous: FirstLoadRecord): FirstLoadRecord;
export declare function compare(
    measured: Record<string, RouteFirstLoad>,
    recorded: FirstLoadRecord,
): { problems: string[]; notes: string[] };
