// Types for scripts/pdfjs-assets.mjs, so TypeScript tests can import it
// (tsconfig has allowJs off). This file declares the module's exports and
// nothing else; the behaviour lives in the .mjs and its tests.

export declare function declaredPdfjsVersion(root?: string): string;
export declare function copyPdfjsAssets(root?: string): { version: string; target: string; files: string[] };
