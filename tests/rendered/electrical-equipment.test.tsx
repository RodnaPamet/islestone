/** @jest-environment jsdom */

/**
 * The equipment library in the browser (sub-phase 4.6b; owner decision 413):
 *
 *   - Settings → Equipment library lists the entries, adds one with its typed
 *     values and remark (a decimal comma, nothing sent while a value is
 *     refused), changes one on the version read (`If-Match`) with its remark,
 *     names the entry a name collides with by case alone (decision 568),
 *     previews a CSV with the server's own parser and imports it, and offers
 *     no write to a caller the server says may not manage;
 *   - the inspector's section picks an entry and hands the panel the change
 *     that copies its values with its id (never its remark, decision 567), names the entry a symbol was copied
 *     from, says when the drawing differs, copies it again on "Update from
 *     library", says when the entry is gone, and offers neither to a reader.
 *
 * Queries by role and label; jest-axe on the Settings page.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/settings/electrical-equipment',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { ElectricalPanel, type ElectricalPanelProps } from '@/components/canvas/electrical/ElectricalPanel';
import { ElectricalEquipmentSettings } from '@/components/settings/ElectricalEquipmentSettings';

import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

const SUMMARY = { id: 'eq1', kind: 'pv-module', manufacturer: 'Example Solar', model: 'ES-440', version: 3, updatedAt: '2026-12-01T00:00:00.000Z' };
const ENTRY = { ...SUMMARY, values: { pmaxWp: 440, vocV: 49.5, iscA: 11.2 }, remark: 'Order through the depot' };
const LIST = { entries: [SUMMARY, { ...SUMMARY, id: 'eq2', kind: 'inverter', manufacturer: 'Acme', model: 'INV-5' }], limit: 2000 };

describe('Settings → Equipment library', () => {
    it('lists the entries with no axe violations', async () => {
        installFetch({ 'GET /electrical-equipment': { body: LIST } });
        const { container } = renderWorkspace(<ElectricalEquipmentSettings title="Equipment library" manage />);
        expect(screen.getByRole('heading', { level: 1, name: 'Equipment library' })).toBeInTheDocument();
        const table = await screen.findByTestId('settings-equipment-table');
        await within(table).findByText('Example Solar');
        expect(within(table).getByText('INV-5')).toBeInTheDocument();
        expect(within(table).getByText('PV module')).toBeInTheDocument();
        expect(await axe(container)).toHaveNoViolations();
    });

    it("adds an entry with its typed values, a decimal comma read, and sends nothing while a value is refused", async () => {
        const { calls } = installFetch({
            'GET /electrical-equipment': { body: { entries: [], limit: 2000 } },
            'POST /electrical-equipment': { status: 201, body: ENTRY },
        });
        renderWorkspace(<ElectricalEquipmentSettings title="Equipment library" manage />);
        fireEvent.click(await screen.findByRole('button', { name: 'Equipment' }));
        const dialog = await screen.findByRole('dialog');
        fireEvent.change(within(dialog).getByLabelText(/^Manufacturer/), { target: { value: 'Example Solar' } });
        fireEvent.change(within(dialog).getByLabelText(/^Model/), { target: { value: 'ES-440' } });
        fireEvent.change(within(dialog).getByLabelText('Maximum power (STC) (Wp)'), { target: { value: '5000' } });
        fireEvent.change(within(dialog).getByLabelText('Open-circuit voltage (V)'), { target: { value: '49,5' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Add equipment' }));
        expect(await within(dialog).findByText('Between 0 and 2000 Wp.')).toBeInTheDocument();
        expect(calls.some((c) => c.method === 'POST')).toBe(false);

        fireEvent.change(within(dialog).getByLabelText('Maximum power (STC) (Wp)'), { target: { value: '440' } });
        fireEvent.change(within(dialog).getByLabelText('Remark'), { target: { value: ' Spare stock ' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Add equipment' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'POST')).toBeDefined());
        expect(calls.find((c) => c.method === 'POST')!.body).toEqual({
            kind: 'pv-module',
            manufacturer: 'Example Solar',
            model: 'ES-440',
            values: { pmaxWp: 440, vocV: 49.5 },
            remark: 'Spare stock',
        });
    });

    it('changes an entry on the version it read', async () => {
        const { calls } = installFetch({
            'GET /electrical-equipment': { body: LIST },
            'GET /electrical-equipment/eq1': { body: ENTRY },
            'PATCH /electrical-equipment/eq1': { body: { ...ENTRY, version: 4 } },
        });
        renderWorkspace(<ElectricalEquipmentSettings title="Equipment library" manage />);
        fireEvent.click(await screen.findByRole('button', { name: 'Edit Example Solar ES-440' }));
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByLabelText('Short-circuit current (A)')).toHaveValue('11.2');
        expect(within(dialog).getByLabelText('Remark')).toHaveValue('Order through the depot');
        expect(within(dialog).getByText("Kind: PV module. An entry's kind cannot change.")).toBeInTheDocument();
        fireEvent.change(within(dialog).getByLabelText('Short-circuit current (A)'), { target: { value: '' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'PATCH')).toBeDefined());
        const patch = calls.find((c) => c.method === 'PATCH')!;
        expect(patch.ifMatch).toBe('"3"');
        expect(patch.body).toEqual({ manufacturer: 'Example Solar', model: 'ES-440', values: { pmaxWp: 440, vocV: 49.5 }, remark: 'Order through the depot' });
    });

    it('names the entry a new one collides with when only the capitals differ', async () => {
        installFetch({
            'GET /electrical-equipment': { body: LIST },
            'POST /electrical-equipment': {
                status: 409,
                body: {
                    error: {
                        code: 'CONFLICT',
                        message: 'The library already holds that manufacturer and model, spelled with other capitals.',
                        details: { reason: 'EQUIPMENT_EXISTS_IGNORING_CASE', existing: { id: 'eq1', manufacturer: 'Example Solar', model: 'ES-440' } },
                    },
                },
            },
        });
        renderWorkspace(<ElectricalEquipmentSettings title="Equipment library" manage />);
        fireEvent.click(await screen.findByRole('button', { name: 'Equipment' }));
        const dialog = await screen.findByRole('dialog');
        fireEvent.change(within(dialog).getByLabelText(/^Manufacturer/), { target: { value: 'EXAMPLE SOLAR' } });
        fireEvent.change(within(dialog).getByLabelText(/^Model/), { target: { value: 'es-440' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Add equipment' }));
        expect(await within(dialog).findByText(/already holds Example Solar ES-440, spelled with other capitals/)).toBeInTheDocument();
    });

    it('previews a CSV with every problem named, then imports a clean one', async () => {
        const { calls } = installFetch({
            'GET /electrical-equipment': { body: { entries: [], limit: 2000 } },
            'POST /electrical-equipment/import': { body: { created: 2, updated: 0 } },
        });
        renderWorkspace(<ElectricalEquipmentSettings title="Equipment library" manage />);
        fireEvent.click(await screen.findByRole('button', { name: 'Import CSV' }));
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByTestId('equipment-import-header').textContent).toMatch(/^manufacturer,model,pmaxWp,/);
        const text = within(dialog).getByLabelText('Or paste the list');
        fireEvent.change(text, { target: { value: 'manufacturer,model,pmaxWp\nA,B,9999' } });
        expect(within(dialog).getByText('Line 2, pmaxWp: outside its bounds')).toBeInTheDocument();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Import' }));
        expect(await within(dialog).findByText('Fix the listed problems first.')).toBeInTheDocument();
        expect(calls.some((c) => c.method === 'POST')).toBe(false);

        fireEvent.change(text, { target: { value: 'manufacturer;model;pmaxWp\nA;B;440\nA;C;450' } });
        expect(within(dialog).getByRole('status')).toHaveTextContent('2 rows ready to import.');
        fireEvent.click(within(dialog).getByRole('button', { name: 'Import' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'POST')).toBeDefined());
        expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ kind: 'pv-module', csv: 'manufacturer;model;pmaxWp\nA;B;440\nA;C;450' });
    });

    it('offers no write to a caller who may not manage', async () => {
        installFetch({ 'GET /electrical-equipment': { body: LIST } });
        renderWorkspace(<ElectricalEquipmentSettings title="Equipment library" manage={false} />, { role: 'MEMBER' });
        await screen.findByText('Example Solar');
        expect(screen.queryByRole('button', { name: 'Equipment' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Import CSV' })).toBeNull();
        expect(screen.queryByRole('button', { name: /^Edit / })).toBeNull();
        expect(screen.getByText('Only an admin can change the equipment library.')).toBeInTheDocument();
    });
});

describe("the inspector's equipment section", () => {
    const STRING = { kind: 'symbol' as const, id: 'shape:pv1', props: { symbol: 'pv-string' as const, designation: 'PV1', modulesInSeries: 12, vmpV: 40 } };

    function panel(overrides: Partial<ElectricalPanelProps> = {}) {
        const props: ElectricalPanelProps = {
            editable: true,
            selection: STRING,
            selectedCount: 1,
            conductorToolActive: false,
            onPlace: jest.fn(),
            onConductorTool: jest.fn(),
            onChange: jest.fn(),
            onTurn: jest.fn(),
            library: true,
            ...overrides,
        };
        renderWorkspace(<ElectricalPanel {...props} />);
        return props;
    }

    it("picks an entry of the kinds the symbol takes and copies its values with its id, leaving the string's own", async () => {
        const { calls } = installFetch({
            'GET /electrical-equipment': { body: { entries: [SUMMARY], limit: 2000 } },
            'GET /electrical-equipment/eq1': { body: ENTRY },
        });
        const props = panel();
        const section = screen.getByRole('region', { name: 'Equipment library' });
        fireEvent.click(within(section).getByRole('combobox', { name: 'Choose equipment' }));
        fireEvent.click(await screen.findByRole('option', { name: 'Example Solar ES-440' }));
        await waitFor(() => expect(props.onChange).toHaveBeenCalled());
        expect(calls.find((c) => c.method === 'GET' && c.path === '/electrical-equipment')!.search.get('kind')).toBe('pv-module');
        const [id, change] = (props.onChange as jest.Mock).mock.calls[0]!;
        expect(id).toBe('shape:pv1');
        expect(change).toMatchObject({ manufacturer: 'Example Solar', model: 'ES-440', pmaxWp: 440, vocV: 49.5, iscA: 11.2, equipmentId: 'eq1' });
        expect(change).toHaveProperty('vmpV', undefined);
        expect(change).not.toHaveProperty('modulesInSeries');
        expect(change).not.toHaveProperty('designation');
        expect(change).not.toHaveProperty('remark');
    });

    it('names the entry a symbol was copied from, says how it differs, and copies it again on "Update from library"', async () => {
        installFetch({ 'GET /electrical-equipment': { body: { entries: [SUMMARY], limit: 2000 } }, 'GET /electrical-equipment/eq1': { body: ENTRY } });
        const props = panel({
            selection: { ...STRING, props: { ...STRING.props, vmpV: undefined, manufacturer: 'Example Solar', model: 'ES-440', pmaxWp: 430, vocV: 49.5, iscA: 11.2, equipmentId: 'eq1' } },
        });
        expect(await screen.findByText('Values copied from Example Solar ES-440.')).toBeInTheDocument();
        expect(screen.getByText('1 value differs from the library entry.')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Update from library' }));
        await waitFor(() => expect(props.onChange).toHaveBeenCalledWith('shape:pv1', expect.objectContaining({ pmaxWp: 440, equipmentId: 'eq1' })));
    });

    it('says when the entry is gone, and offers a reader neither picking nor updating', async () => {
        installFetch({ 'GET /electrical-equipment/eq9': { status: 404, body: { error: { code: 'NOT_FOUND', message: 'That equipment is not in the library.' } } } });
        panel({ editable: false, selection: { ...STRING, props: { ...STRING.props, equipmentId: 'eq9' } } });
        expect(await screen.findByText('The library entry these values came from has been removed. The values stay as they are.')).toBeInTheDocument();
        expect(screen.queryByRole('combobox', { name: 'Choose equipment' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Update from library' })).toBeNull();
    });

    it('is not shown on a symbol no library kind is picked onto', () => {
        installFetch({});
        panel({ selection: { kind: 'symbol', id: 'shape:f1', props: { symbol: 'fuse', designation: 'F1' } } });
        expect(screen.queryByRole('region', { name: 'Equipment library' })).toBeNull();
    });
});
