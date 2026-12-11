/** @jest-environment jsdom */

/**
 * An electrical design canvas's tables, title block and work-item links in
 * the side panel (sub-phase 4.6d; decisions 408 and 409): the Tables view
 * reads each string and each bill of materials line from the drawing, sets
 * the conductor margin, downloads each table as a CSV made in the browser
 * with every formula neutralised, and hands the ticked strings and lines to
 * "Create work items" with their proposed titles; the inspector edits the
 * title block's fields and a symbol's link to a work item, offered only as
 * the server's affordances say. Queries by role or label.
 */
import { act, fireEvent, screen, within } from '@testing-library/react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/pages/cv-1',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { CanvasItemsProvider } from '@/components/canvas/CanvasItems';
import { ElectricalPanel, type ElectricalPanelProps } from '@/components/canvas/electrical/ElectricalPanel';
import { electricalTablesOf } from '@/lib/electrical/tables';

import { drawing, INVERTER, MODULE, BASIS } from '../helpers/electrical-drawing';
import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

const CABLE = { lengthM: 20, crossSectionMm2: '4', material: 'Cu', cableType: 'H1Z2Z2-K', cores: 1 };

function records() {
    const d = drawing()
        .symbol('shape:s1', 'pv-string', { ...MODULE, designation: '=S1', modulesInSeries: 10 })
        .symbol('shape:s2', 'pv-string', { ...MODULE, designation: 'S2', modulesInSeries: 10, workItemId: 'wi-1' })
        .symbol('shape:inv', 'inverter', { ...INVERTER, designation: 'INV1', mpptInputs: 2 })
        .wire('shape:w1', ['shape:s1', 'dc'], ['shape:inv', 'mppt-1'], 'DC', { ...CABLE, designation: 'W1' })
        .wire('shape:w2', ['shape:s2', 'dc'], ['shape:inv', 'mppt-2'], 'DC', { ...CABLE, designation: 'W2' })
        .build();
    return [
        { typeName: 'document', id: 'document:document', meta: { designBasis: BASIS, billOfMaterials: { conductorMarginPct: 10 } } },
        ...d.shapes.map((s) => ({ typeName: 'shape', ...s })),
        ...d.bindings.map((b) => ({ typeName: 'binding', ...b })),
        // An array layout (4.6e) placing four of S1's ten modules.
        {
            typeName: 'shape',
            id: 'shape:al1',
            type: 'islestone-array-layout',
            props: { designation: 'Roof A', rows: 1, columns: 4, orientation: 'portrait', strings: ['shape:s1'], cells: [1, 1, 1, 1], w: 172, h: 64 },
        },
    ];
}

const REFS = { refs: [{ id: 'wi-1', access: 'read', key: 'ISL-7', title: 'Mount S2', stateName: 'Todo', stateCategory: 'UNSTARTED', assigneeId: null, dueDate: null, review: null }] };

function panel(overrides: Partial<ElectricalPanelProps> = {}, ids: string[] = ['wi-1']) {
    const items = { mayLink: true, mayCreate: true, room: 500, onLink: jest.fn(), onUnlink: jest.fn(), onCreate: jest.fn() };
    const props: ElectricalPanelProps = {
        editable: true,
        selection: null,
        selectedCount: 0,
        conductorToolActive: false,
        onPlace: jest.fn(),
        onConductorTool: jest.fn(),
        onChange: jest.fn(),
        onTurn: jest.fn(),
        tables: electricalTablesOf(records()),
        billSettings: { conductorMarginPct: 10 },
        onMarginChange: jest.fn(),
        onPlaceTitleBlock: jest.fn(),
        items,
        title: 'Roof PV',
        printHref: '/t/acme/pages/cv-1/print',
        ...overrides,
    };
    renderWorkspace(
        <CanvasItemsProvider ids={ids} readsItems>
            <ElectricalPanel {...props} />
        </CanvasItemsProvider>,
    );
    return { props, items };
}

/** The CSV a download button made: the `data:` link it followed. */
function captureDownload(): { csv: () => string; name: () => string } {
    let href = '';
    let download = '';
    jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
        href = this.href;
        download = this.download;
    });
    return { csv: () => decodeURIComponent(href.replace(/^data:text\/csv;charset=utf-8,/, '')), name: () => download };
}

afterEach(() => jest.restoreAllMocks());

describe('the Tables view', () => {
    async function openTables() {
        installFetch({ 'GET /work-items/refs': { body: REFS }, 'GET /users/assignable': { body: [] } });
        const out = panel();
        fireEvent.click(screen.getByRole('radio', { name: 'Tables' }));
        await act(async () => {});
        return out;
    }

    it('lists each string with its input and figures, and each bill of materials line', async () => {
        await openTables();
        const strings = within(screen.getByRole('region', { name: 'String table' }));
        expect(strings.getAllByTestId('electrical-string-row').map((r) => r.getAttribute('data-shape-id'))).toEqual(['shape:s1', 'shape:s2']);
        expect(strings.getAllByText('INV1 MPPT 1')).toHaveLength(1);
        expect(strings.getByText('ISL-7')).toBeInTheDocument();
        // S1's modules on the array layout (4.6e), against the string's ten.
        const [s1, s2] = strings.getAllByTestId('electrical-string-row');
        expect(within(s1!).getByTestId('electrical-string-layouts')).toHaveTextContent('4 of 10 modules placed on array layouts');
        expect(within(s2!).queryByTestId('electrical-string-layouts')).toBeNull();
        const bill = within(screen.getByRole('region', { name: 'Bill of materials' }));
        expect(bill.getByText('20 × PV module')).toBeInTheDocument();
        expect(bill.getByText('44 m × Cable, DC')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Print view' })).toHaveAttribute('href', '/t/acme/pages/cv-1/print');
    });

    it('downloads the string table as a CSV with its formulas neutralised and the commissioning columns empty', async () => {
        await openTables();
        const download = captureDownload();
        fireEvent.click(within(screen.getByRole('region', { name: 'String table' })).getByRole('button', { name: 'Download CSV' }));
        const lines = download.csv().replace(/^﻿/, '').trim().split('\r\n');
        expect(lines[0]).toMatch(/^String,Input,Module,Modules in series,/);
        expect(lines[1]).toMatch(/^'=S1,/);
        expect(lines[1]!.endsWith(',,,')).toBe(true);
        expect(download.name()).toBe('roof-pv-string-table.csv');
    });

    it("sets the conductor margin, and creates work items from the ticked strings and lines, a string's only while unlinked", async () => {
        const { props, items } = await openTables();
        fireEvent.change(screen.getByRole('textbox', { name: 'Conductor margin (%)' }), { target: { value: '15' } });
        fireEvent.blur(screen.getByRole('textbox', { name: 'Conductor margin (%)' }));
        expect(props.onMarginChange).toHaveBeenCalledWith(15);
        // S2 is linked already: it has no box.
        expect(screen.queryByRole('checkbox', { name: 'Choose S2 for work items' })).toBeNull();
        fireEvent.click(screen.getByRole('checkbox', { name: 'Choose =S1 for work items' }));
        fireEvent.click(screen.getByRole('checkbox', { name: 'Choose 20 × PV module for work items' }));
        fireEvent.click(screen.getByRole('button', { name: 'Create work items (2)' }));
        const rows = items.onCreate.mock.calls[0][0];
        expect(rows[0]).toEqual({ shapeId: 'shape:s1', title: 'Mount and connect string =S1 (10 × Acme M400)' });
        expect(rows[1].line).toMatch(/^pv-module-[0-9a-f]{8}$/);
        expect(rows[1].title).toBe('Supply 20 × PV module: Acme M400');
    });

    it('offers no creation to a person who may not create items, nor while the canvas takes no edits', async () => {
        installFetch({ 'GET /work-items/refs': { body: REFS } });
        panel({ items: { mayLink: false, mayCreate: false, room: 500, onLink: jest.fn(), onUnlink: jest.fn(), onCreate: jest.fn() } });
        fireEvent.click(screen.getByRole('radio', { name: 'Tables' }));
        expect(screen.queryByRole('checkbox')).toBeNull();
        expect(screen.queryByRole('button', { name: /Create work items/ })).toBeNull();
    });
});

describe('the title block and a symbol\'s work item', () => {
    it('places the title block, and edits its fields', () => {
        installFetch({});
        const { props } = panel({ selection: { kind: 'titleBlock', id: 'shape:tb', props: { project: 'House', site: '', designer: '', revision: 'A', date: '' } } }, []);
        fireEvent.click(screen.getByRole('button', { name: 'Title block' }));
        expect(props.onPlaceTitleBlock).toHaveBeenCalled();
        const site = screen.getByRole('textbox', { name: 'Site' });
        fireEvent.change(site, { target: { value: 'Sofia' } });
        fireEvent.blur(site);
        expect(props.onChange).toHaveBeenCalledWith('shape:tb', { site: 'Sofia' });
    });

    it('shows the linked item and unlinks it', async () => {
        installFetch({ 'GET /work-items/refs': { body: REFS } });
        const linked = { kind: 'symbol' as const, id: 'shape:s2', props: { symbol: 'pv-string' as const, designation: 'S2', workItemId: 'wi-1' } };
        const { items } = panel({ selection: linked });
        await act(async () => {});
        const section = within(screen.getByRole('region', { name: 'Work item' }));
        expect(section.getByRole('link', { name: /ISL-7/ })).toBeInTheDocument();
        fireEvent.click(section.getByRole('button', { name: 'Unlink' }));
        expect(items.onUnlink).toHaveBeenCalledWith('shape:s2');
    });

    it('offers Link and Create for an unlinked symbol', () => {
        installFetch({});
        const unlinked = { kind: 'symbol' as const, id: 'shape:s1', props: { symbol: 'pv-string' as const, designation: 'S1' } };
        const { items } = panel({ selection: unlinked }, []);
        fireEvent.click(screen.getByRole('button', { name: 'Link…' }));
        expect(items.onLink).toHaveBeenCalledWith('shape:s1');
        fireEvent.click(screen.getByRole('button', { name: 'Create work item' }));
        expect(items.onCreate).toHaveBeenCalledWith([{ shapeId: 'shape:s1', title: '' }]);
    });
});
