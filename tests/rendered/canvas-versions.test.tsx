/** @jest-environment jsdom */

/**
 * A canvas's versions, its diff and its tools, everything but tldraw
 * (sub-phase 4.2d; `docs/canvas.md`, "Versions", "Tidy up" and "Export";
 * decisions 381, 384 and 395):
 *
 *   - the diff list: a summary chip per class with changes, a row per
 *     changed shape or connector named by its kind and text (removed shapes
 *     listed, since the drawing shows the newer version), "No changes" when
 *     nothing changed; no axe violations;
 *   - the tools: "Tidy up" offered only with its affordance, disabled while
 *     the canvas takes no edits, each direction calling the editor once;
 *     Export's four choices, naming the selection when there is one;
 *   - the versions page of a canvas shows a version's drawing (the preview,
 *     loaded on demand, mocked here) with the records the server answered,
 *     "This version is empty" for a version with no shape, and the compare
 *     view on the canvas's own component.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import * as React from 'react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/pages/cv-1/versions',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

const previewCalls: Array<{ records: Array<{ id: string }>; readsItems: boolean }> = [];
const compareCalls: Array<{ fromId: string | null; toId: string | null }> = [];
jest.mock('@/components/canvas/CanvasVersionView', () => ({
    CanvasVersionPreview: (props: { records: Array<{ id: string }>; readsItems: boolean; label: string }) => {
        previewCalls.push(props);
        return <div data-testid="canvas-version-preview">{`${props.label}: ${props.records.map((r) => r.id).join(',')}`}</div>;
    },
    CanvasVersionCompare: (props: { fromId: string | null; toId: string | null }) => {
        compareCalls.push(props);
        return <div data-testid="canvas-version-compare" />;
    },
}));

import { CanvasDiffOverlay } from '@/components/canvas/CanvasDiffOverlay';
import { CanvasTools } from '@/components/canvas/CanvasTools';
import { PageVersionsView } from '@/components/pages/versions/PageVersionsView';
import { __resetPendingUndoToastsForTest } from '@/components/ui/hooks/use-toast-with-undo';
import { computeCanvasDiff } from '@/lib/canvas/diff';
import type { CanvasRecord } from '@/lib/canvas/schema';
import type { PageVersionsData } from '@/lib/pages/versions';

import { ARROW, BINDING_END, BINDING_START, DOCUMENT, GEO, NOTE, PAGE, richText, TEXT } from '../fixtures/canvas/records';
import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

const recs = (...r: ReadonlyArray<Record<string, unknown>>) => r as unknown as CanvasRecord[];

beforeEach(() => {
    __resetPendingUndoToastsForTest();
    previewCalls.length = 0;
    compareCalls.length = 0;
});

describe('CanvasDiffOverlay', () => {
    it('lists each change by its kind and text, with a chip per class, and has no axe violations', async () => {
        const base = recs(DOCUMENT, PAGE, NOTE, GEO, TEXT, ARROW, BINDING_START);
        const next = recs(DOCUMENT, PAGE, { ...NOTE, x: 900 }, { ...GEO, props: { ...GEO.props, richText: richText('Renamed') } }, ARROW, BINDING_START, BINDING_END);
        const diff = computeCanvasDiff(base, next);
        const { container } = render(
            <>
                <CanvasDiffOverlay diff={diff} base={base} next={next} />
            </>,
        );
        const summary = screen.getByTestId('canvas-diff-summary');
        expect(within(summary).getByText('1 added')).toBeInTheDocument();
        expect(within(summary).getByText('1 removed')).toBeInTheDocument();
        expect(within(summary).getByText('1 moved')).toBeInTheDocument();
        expect(within(summary).getByText('1 changed')).toBeInTheDocument();
        const rows = screen.getAllByTestId('canvas-diff-row');
        expect(rows.map((r) => r.getAttribute('data-diff'))).toEqual(['added', 'removed', 'moved', 'modified']);
        // The removed text shape is listed by its text; the drawing never shows it.
        expect(rows[1]).toHaveTextContent('Hello');
        expect(rows[3]).toHaveTextContent('Renamed');
        expect(await axe(container)).toHaveNoViolations();
    });

    it('says when two versions hold the same canvas', () => {
        const same = recs(DOCUMENT, PAGE, NOTE);
        render(
            <>
                <CanvasDiffOverlay diff={computeCanvasDiff(same, same)} base={same} next={same} />
            </>,
        );
        expect(screen.getByTestId('canvas-diff-empty')).toBeInTheDocument();
        expect(screen.queryByTestId('canvas-diff-row')).toBeNull();
    });
});

describe('CanvasTools', () => {
    const tools = (over: Partial<React.ComponentProps<typeof CanvasTools>> = {}) => {
        const onTidyUp = jest.fn();
        const onExport = jest.fn();
        const view = render(
            <>
                <CanvasTools tidyUp exportable editable selectedShapes={0} onTidyUp={onTidyUp} onExport={onExport} {...over} />
            </>,
        );
        return { onTidyUp, onExport, ...view };
    };

    it('tidies the canvas in the chosen direction, once', async () => {
        const { onTidyUp } = tools();
        fireEvent.click(screen.getByTestId('canvas-tidy-up'));
        expect(await screen.findByText('Tidies the whole canvas')).toBeInTheDocument();
        fireEvent.click(screen.getByTestId('canvas-tidy-tb'));
        expect(onTidyUp).toHaveBeenCalledTimes(1);
        expect(onTidyUp).toHaveBeenCalledWith('TB');
    });

    it('offers no Tidy up without its affordance, and disables it while the canvas takes no edits', () => {
        tools({ tidyUp: false });
        expect(screen.queryByTestId('canvas-tidy-up')).toBeNull();
        expect(screen.getByTestId('canvas-export')).toBeInTheDocument();
    });

    it('disables Tidy up on a read-only canvas, and renders nothing with neither affordance', () => {
        const { unmount } = tools({ editable: false });
        expect(screen.getByTestId('canvas-tidy-up')).toBeDisabled();
        unmount();
        const { container } = tools({ tidyUp: false, exportable: false });
        expect(container.querySelector('[data-testid="canvas-tools"]')).toBeNull();
    });

    it('exports PNG or SVG, light or dark, naming the selection when there is one', async () => {
        const { onExport } = tools({ selectedShapes: 2 });
        fireEvent.click(screen.getByTestId('canvas-export'));
        expect(await screen.findByText('Exports the 2 selected shapes')).toBeInTheDocument();
        for (const id of ['canvas-export-png-light', 'canvas-export-png-dark', 'canvas-export-svg-light', 'canvas-export-svg-dark']) {
            expect(screen.getByTestId(id)).toBeInTheDocument();
        }
        fireEvent.click(screen.getByTestId('canvas-export-svg-dark'));
        expect(onExport).toHaveBeenCalledWith('svg', 'dark');
    });
});

describe("a canvas's versions page", () => {
    const DATA: PageVersionsData = {
        page: { id: 'cv-1', title: 'Board', kind: 'CANVAS' } as PageVersionsData['page'],
        currentAt: '2027-01-10T10:00:00.000Z',
        versions: [
            { id: 'v2', number: 2, origin: 'SAVED', name: 'Plan', createdAt: '2027-01-10T09:30:00.000Z', createdByUserId: 'u-ada', contributorIds: [] },
            { id: 'v1', number: 1, origin: 'AUTOMATIC', name: null, createdAt: '2027-01-10T09:00:00.000Z', createdByUserId: null, contributorIds: [] },
        ],
        truncated: false,
        people: { 'u-ada': 'Ada Lovelace' },
        readsWorkItems: false,
        affordances: { save: true, restore: true },
    };

    it("shows a version's drawing from the records the server answered, and an empty version as empty", async () => {
        installFetch({
            'GET /pages/cv-1/versions': { body: DATA },
            'GET /pages/cv-1/versions/current': { body: { id: 'current', number: null, markdown: '', html: '', canvas: { records: [DOCUMENT, PAGE, NOTE] } } },
            'GET /pages/cv-1/versions/v2': { body: { id: 'v2', number: 2, markdown: '', html: '', canvas: { records: [DOCUMENT, PAGE, GEO, NOTE] } } },
            'GET /pages/cv-1/versions/v1': { body: { id: 'v1', number: 1, markdown: '', html: '', canvas: { records: [DOCUMENT, PAGE] } } },
        });
        renderWorkspace(<PageVersionsView initial={DATA} />);
        expect(await screen.findByText(`Current: ${DOCUMENT.id},${PAGE.id},${NOTE.id}`)).toBeInTheDocument();
        expect(previewCalls.at(-1)?.readsItems).toBe(false);
        fireEvent.click(screen.getByRole('button', { name: /Version 2: Plan/ }));
        expect(await screen.findByText(/shape:geo1/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /Version 1/ }));
        expect(await screen.findByText('This version is empty.')).toBeInTheDocument();
        expect(screen.queryByTestId('page-version-content')).toBeNull();
        await act(async () => undefined);
    });

    it("compares on the canvas's own view, never the text diff", async () => {
        installFetch({
            'GET /pages/cv-1/versions': { body: DATA },
            'GET /pages/cv-1/versions/current': { body: { id: 'current', number: null, markdown: '', html: '', canvas: { records: [DOCUMENT, PAGE] } } },
        });
        renderWorkspace(<PageVersionsView initial={DATA} />);
        fireEvent.click(await screen.findByTestId('page-versions-compare'));
        expect(await screen.findByTestId('canvas-version-compare')).toBeInTheDocument();
        expect(compareCalls.at(-1)).toMatchObject({ fromId: expect.any(String), toId: expect.any(String) });
        expect(screen.queryByTestId('page-version-diff')).toBeNull();
    });
});
