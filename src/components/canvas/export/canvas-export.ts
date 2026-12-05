/**
 * PNG and SVG export of a canvas, made in the browser (sub-phase 4.2d;
 * `docs/canvas.md`, "Export"; owner decision 384): the selection or the whole
 * canvas, light or dark, downloaded as a file; no PDF, no clipboard, no
 * evidence, nothing sent to the server and nothing audited (it is what the
 * reader already sees).
 *
 * tldraw renders the shapes (`getSvgString`, `toImage`), in the colour scheme
 * asked for (`darkMode`), with no background of its own; this module puts the
 * chosen theme's background under them (`injectBackgroundRect` for SVG,
 * `compositeOntoBackground` for PNG) and downloads the result. Fonts are not
 * embedded: the canvas ships no font file (decision 382), so the export names
 * Islestone's font stacks and a viewer's own fonts draw the text. Loaded
 * with `import()` by the editor, it never imports tldraw (the editor is
 * typed by what it calls).
 *
 * Adapted from inflect-compliance (`src/lib/processes/tldraw-canvas-export.ts`
 * and `src/lib/processes/canvas-export-shared.ts` at 5528464, BUSL-1.1;
 * PROVENANCE.md): the background rectangle and composite, the padding, the
 * empty-canvas refusal, `downloadDataUrl`, `safeFilename` and `blobToDataUrl`
 * are inflect's; the PDF and clipboard paths and the server endpoints are not
 * taken, the selection and the light or dark choice are Islestone's, and the
 * backgrounds are Islestone's canvas colours.
 */

export type CanvasExportFormat = 'png' | 'svg';
export type CanvasExportTheme = 'light' | 'dark';
export type CanvasExportScope = 'selection' | 'canvas';

/** The canvas's background in each theme (tldraw's own, under Islestone's canvas frame). */
export const EXPORT_BACKGROUND: Record<CanvasExportTheme, string> = { light: '#f9fafb', dark: '#101011' };
/** Space around the shapes, in canvas units (inflect's). */
export const EXPORT_PADDING = 24;

interface ShapeIdLike {
    id: string;
}
/** The editor, as far as the export calls it. */
export interface ExportEditorLike {
    getCurrentPageShapes(): ShapeIdLike[];
    getSelectedShapeIds(): string[];
    getSvgString(shapes: never, opts: { background: boolean; padding: number; darkMode: boolean }): Promise<{ svg: string } | undefined>;
    toImage(shapes: never, opts: { format: 'png'; background: boolean; padding: number; darkMode: boolean }): Promise<{ blob: Blob }>;
}

export class EmptyCanvasExportError extends Error {
    constructor() {
        super('There is nothing on this canvas to export.');
        this.name = 'EmptyCanvasExportError';
    }
}

/** A rectangle of `background` under everything else in the SVG. */
export function injectBackgroundRect(svg: string, background: string): string {
    if (!/^#[0-9a-fA-F]{3,8}$/.test(background)) throw new Error(`Not a hex colour: ${background}`);
    const svgAt = svg.indexOf('<svg');
    if (svgAt === -1) throw new Error('Not an SVG document');
    const openTagEnd = svg.indexOf('>', svgAt);
    if (openTagEnd === -1) throw new Error('Malformed SVG: unterminated <svg> tag');
    const rect = `<rect x="0" y="0" width="100%" height="100%" fill="${background}"/>`;
    return svg.slice(0, openTagEnd + 1) + rect + svg.slice(openTagEnd + 1);
}

/**
 * A file name from the canvas's title: its letters and digits in any script
 * (a Bulgarian title keeps its Cyrillic; inflect's took ASCII alone), lower
 * case, every other run of characters one hyphen, at most 60 characters;
 * "canvas" when nothing is left.
 */
export function safeFilename(title: string, ext: string): string {
    const stem =
        Array.from(
            title
                .normalize('NFC')
                .toLowerCase()
                .replace(/[^\p{L}\p{N}]+/gu, '-')
                .replace(/^-+|-+$/g, ''),
        )
            .slice(0, 60)
            .join('')
            .replace(/-+$/, '') || 'canvas';
    return `${stem}.${ext}`;
}

function downloadDataUrl(dataUrl: string, filename: string): void {
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
}

function blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => (typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Could not read the exported image')));
        reader.onerror = () => reject(reader.error ?? new Error('Could not read the exported image'));
        reader.readAsDataURL(blob);
    });
}

async function compositeOntoBackground(blob: Blob, background: string): Promise<Blob> {
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not get a 2D context for the export');
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0);
    return new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((out) => (out ? resolve(out) : reject(new Error('Could not encode the export'))), 'image/png');
    });
}

/** The shapes an export draws: the selection, or every shape on the canvas. */
export function shapesToExport(editor: ExportEditorLike, scope: CanvasExportScope): string[] {
    const ids = scope === 'selection' ? editor.getSelectedShapeIds() : editor.getCurrentPageShapes().map((s) => s.id);
    if (ids.length === 0) throw new EmptyCanvasExportError();
    return ids;
}

/** Export and download (module docblock); answers the file name. */
export async function exportCanvas(
    editor: ExportEditorLike,
    opts: { format: CanvasExportFormat; theme: CanvasExportTheme; scope: CanvasExportScope; title: string },
): Promise<string> {
    const ids = shapesToExport(editor, opts.scope);
    const background = EXPORT_BACKGROUND[opts.theme];
    const darkMode = opts.theme === 'dark';
    const filename = safeFilename(opts.title, opts.format);
    if (opts.format === 'svg') {
        const result = await editor.getSvgString(ids as never, { background: false, padding: EXPORT_PADDING, darkMode });
        if (!result) throw new EmptyCanvasExportError();
        downloadDataUrl(`data:image/svg+xml;utf8,${encodeURIComponent(injectBackgroundRect(result.svg, background))}`, filename);
        return filename;
    }
    const { blob } = await editor.toImage(ids as never, { format: 'png', background: false, padding: EXPORT_PADDING, darkMode });
    downloadDataUrl(await blobToDataUrl(await compositeOntoBackground(blob, background)), filename);
    return filename;
}
