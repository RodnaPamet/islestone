/**
 * The canvas's PNG and SVG export helpers (sub-phase 4.2d; owner decision
 * 384): the background under an SVG, the file name, the scope.
 */
import { EmptyCanvasExportError, injectBackgroundRect, safeFilename, shapesToExport, type ExportEditorLike } from '@/components/canvas/export/canvas-export';

const editor = (shapes: string[], selected: string[]): ExportEditorLike => ({
    getCurrentPageShapes: () => shapes.map((id) => ({ id })),
    getSelectedShapeIds: () => selected,
    getSvgString: async () => undefined,
    toImage: async () => ({ blob: new Blob() }),
});

describe('canvas export', () => {
    it('puts the background under everything in the SVG and refuses a colour that is not hex', () => {
        const svg = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10"><g/></svg>';
        expect(injectBackgroundRect(svg, '#101011')).toBe('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10"><rect x="0" y="0" width="100%" height="100%" fill="#101011"/><g/></svg>');
        expect(() => injectBackgroundRect(svg, 'red" onload="x')).toThrow('Not a hex colour');
        expect(() => injectBackgroundRect('<g/>', '#fff')).toThrow('Not an SVG document');
    });

    it('names the file from the title', () => {
        expect(safeFilename('Launch plan: Q3 / board', 'png')).toBe('launch-plan-q3-board.png');
        expect(safeFilename('План за пускане', 'svg')).toBe('план-за-пускане.svg');
        expect(safeFilename(' / :: ', 'svg')).toBe('canvas.svg');
        expect(safeFilename('a'.repeat(59) + ' b', 'png')).toBe(`${'a'.repeat(59)}.png`);
    });

    it('exports the selection, or the whole canvas, and refuses an empty one', () => {
        expect(shapesToExport(editor(['shape:a', 'shape:b'], ['shape:b']), 'selection')).toEqual(['shape:b']);
        expect(shapesToExport(editor(['shape:a', 'shape:b'], ['shape:b']), 'canvas')).toEqual(['shape:a', 'shape:b']);
        expect(() => shapesToExport(editor([], []), 'canvas')).toThrow(EmptyCanvasExportError);
    });
});
