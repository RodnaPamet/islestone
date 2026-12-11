/**
 * The documentation pack in the side panel's Tables view (sub-phase 4.6g;
 * `ElectricalPackPanel.tsx`, `use-electrical-pdf.ts`): the pack's print view,
 * "Make PDF" offered only as the server's `viewer.request` says, the request
 * sent and the panel preparing, a PDF being
 * checked, held, or available to download through the page's file route,
 * and a PDF older than the drawing said so.
 */
import { act, fireEvent, screen, within } from '@testing-library/react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/pages/cv-1',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { CanvasItemsProvider } from '@/components/canvas/CanvasItems';
import { ElectricalPanel, type ElectricalPanelProps } from '@/components/canvas/electrical/ElectricalPanel';
import { electricalTablesOf } from '@/lib/electrical/tables';

import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

const PDF_PATH = 'GET /pages/cv-1/electrical-pdf';

function pdf(overrides: Record<string, unknown> = {}) {
    return {
        id: 'att-pdf',
        fileName: 'Roof PV – documentation pack.pdf',
        byteCount: 52_000,
        contentType: 'application/pdf',
        state: 'available',
        held: null,
        preview: 'pdf',
        thumbnail: false,
        imageWidth: null,
        imageHeight: null,
        createdAt: '2026-12-02T10:00:00.000Z',
        createdBy: { id: 'u1', name: 'Ana' },
        commentId: null,
        removable: false,
        allowed: false,
        allowable: false,
        recheckable: true,
        ...overrides,
    };
}

function panel() {
    const props: ElectricalPanelProps = {
        editable: true,
        selection: null,
        selectedCount: 0,
        conductorToolActive: false,
        onPlace: jest.fn(),
        onConductorTool: jest.fn(),
        onChange: jest.fn(),
        onTurn: jest.fn(),
        tables: electricalTablesOf([]),
        billSettings: {},
        onMarginChange: jest.fn(),
        onPlaceTitleBlock: jest.fn(),
        items: null,
        title: 'Roof PV',
        printHref: '/t/acme/pages/cv-1/print',
        pack: { pageId: 'cv-1', printHref: '/t/acme/pages/cv-1/print?view=pack' },
    };
    renderWorkspace(
        <CanvasItemsProvider ids={[]} readsItems>
            <ElectricalPanel {...props} />
        </CanvasItemsProvider>,
    );
}

async function openTables() {
    fireEvent.click(screen.getByRole('radio', { name: 'Tables' }));
    await act(async () => {});
}

afterEach(() => jest.restoreAllMocks());

describe('the documentation pack in the Tables view', () => {
    it('links to the pack’s print view, and offers no PDF to a reader', async () => {
        installFetch({ [PDF_PATH]: { body: { pdf: null, stale: false, viewer: { request: false } } } });
        panel();
        await openTables();
        const pack = within(screen.getByRole('region', { name: 'Documentation pack' }));
        expect(pack.getByRole('link', { name: "Open the pack's print view" })).toHaveAttribute('href', '/t/acme/pages/cv-1/print?view=pack');
        expect(pack.getByText('No PDF yet.')).toBeInTheDocument();
        expect(pack.queryByRole('button', { name: 'Make PDF' })).toBeNull();
    });

    it('asks for the PDF and says it is being prepared', async () => {
        const { calls } = installFetch({
            [PDF_PATH]: { body: { pdf: null, stale: false, viewer: { request: true } } },
            'POST /pages/cv-1/electrical-pdf': { status: 202, body: { requested: true, pageId: 'cv-1' } },
        });
        panel();
        await openTables();
        const pack = within(screen.getByRole('region', { name: 'Documentation pack' }));
        await act(async () => {
            fireEvent.click(pack.getByRole('button', { name: 'Make PDF' }));
        });
        expect(calls.some((c) => c.method === 'POST' && c.path === '/pages/cv-1/electrical-pdf')).toBe(true);
        expect(pack.getByText('Preparing the PDF…')).toBeInTheDocument();
        expect(pack.getByRole('button', { name: 'Make PDF' })).toBeDisabled();
    });

    it('a PDF being checked, held, or available to download, and older than the drawing', async () => {
        installFetch({ [PDF_PATH]: { body: { pdf: pdf(), stale: true, viewer: { request: true } } } });
        panel();
        await openTables();
        const pack = within(screen.getByRole('region', { name: 'Documentation pack' }));
        expect(pack.getByRole('link', { name: 'Download PDF' }).getAttribute('href')).toMatch(/\/pages\/cv-1\/files\/att-pdf\?as=download$/);
        expect(pack.getByText('The drawing or one of its underlays has changed since this PDF was made.')).toBeInTheDocument();
        expect(pack.getByRole('button', { name: 'Make the PDF again' })).toBeEnabled();
    });

    it('a held PDF is not offered for download', async () => {
        installFetch({ [PDF_PATH]: { body: { pdf: pdf({ state: 'held', held: 'UNCHECKED' }), stale: false, viewer: { request: false } } } });
        panel();
        await openTables();
        const pack = within(screen.getByRole('region', { name: 'Documentation pack' }));
        expect(pack.getByText('The PDF is held: its check could not finish or found something unsafe.')).toBeInTheDocument();
        expect(pack.queryByRole('link', { name: 'Download PDF' })).toBeNull();
    });
});
