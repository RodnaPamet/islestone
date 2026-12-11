/** @jest-environment jsdom */

/**
 * An electrical design canvas's side panel (sub-phase 4.6a; decisions 401,
 * 403, 411 and 413): the palette places each symbol and turns the conductor
 * tool on; the inspector reads the one selected symbol or conductor, its
 * typed values with their units, marks the values a check needs and counts
 * the missing ones, keeps a value only within its bounds, takes an emptied
 * value off the shape, and is read-only for a reader. Queries by role or
 * label.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';

import { ElectricalPanel, optionKey, parseFieldNumber, type ElectricalPanelProps } from '@/components/canvas/electrical/ElectricalPanel';
import { ELECTRICAL_SYMBOL_IDS, symbolFields } from '@/lib/electrical/spec';

const wrap = (ui: ReactNode) => render(<div>{ui}</div>);

function panel(overrides: Partial<ElectricalPanelProps> = {}) {
    const props: ElectricalPanelProps = {
        editable: true,
        selection: null,
        selectedCount: 0,
        conductorToolActive: false,
        onPlace: jest.fn(),
        onConductorTool: jest.fn(),
        onChange: jest.fn(),
        onTurn: jest.fn(),
        ...overrides,
    };
    wrap(<ElectricalPanel {...props} />);
    return props;
}

const INVERTER = { kind: 'symbol' as const, id: 'shape:inv1', props: { symbol: 'inverter' as const, designation: 'INV1', ratedAcPowerKw: 5 } };

describe('the palette', () => {
    it('offers every symbol, grouped, and places the one pressed', () => {
        const props = panel();
        const palette = screen.getByRole('region', { name: 'Symbols' });
        expect(within(palette).getAllByRole('button').length).toBe(ELECTRICAL_SYMBOL_IDS.length + 1);
        expect(within(palette).getByRole('group', { name: 'Conversion' })).toBeInTheDocument();
        fireEvent.click(within(palette).getByRole('button', { name: 'Hybrid inverter' }));
        expect(props.onPlace).toHaveBeenCalledWith('hybrid-inverter');
    });

    it('turns the conductor tool on and says when it is on', () => {
        const props = panel({ conductorToolActive: true });
        const button = screen.getByRole('button', { name: 'Conductor' });
        expect(button).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(button);
        expect(props.onConductorTool).toHaveBeenCalled();
    });

    it('is not offered to a reader', () => {
        panel({ editable: false });
        expect(screen.queryByRole('region', { name: 'Symbols' })).toBeNull();
    });
});

describe('the inspector', () => {
    it('asks for one selection', () => {
        panel({ selectedCount: 2 });
        expect(screen.getByText('Select one symbol, conductor or array layout to see its values.')).toBeInTheDocument();
    });

    it("reads a symbol's fields with their units, and counts the values the checks need that are missing", () => {
        panel({ selection: INVERTER, selectedCount: 1 });
        const inspector = screen.getByRole('region', { name: 'Inverter' });
        expect(within(inspector).getByLabelText('Rated AC power (kW)')).toHaveValue('5');
        expect(within(inspector).getByLabelText('Maximum DC voltage (V)')).toHaveValue('');
        const needed = symbolFields('inverter').filter((f) => f.neededForChecks).length;
        expect(within(inspector).getByRole('status')).toHaveTextContent(`${needed - 1} values the checks need are not filled in.`);
        expect(within(inspector).getAllByText('Needed for checks').length).toBe(needed);
    });

    it('keeps a value only within its bounds, and takes an emptied one off the shape', () => {
        const props = panel({ selection: INVERTER, selectedCount: 1 });
        const mppt = screen.getByLabelText('MPPT inputs');
        fireEvent.change(mppt, { target: { value: '33' } });
        fireEvent.blur(mppt);
        expect(screen.getByText('Between 1 and 32 .')).toBeInTheDocument();
        fireEvent.change(mppt, { target: { value: '1.5' } });
        fireEvent.blur(mppt);
        expect(screen.getByText('A whole number.')).toBeInTheDocument();
        expect(props.onChange).not.toHaveBeenCalled();
        fireEvent.change(mppt, { target: { value: '4' } });
        fireEvent.blur(mppt);
        expect(props.onChange).toHaveBeenLastCalledWith('shape:inv1', { mpptInputs: 4 });
        const power = screen.getByLabelText('Rated AC power (kW)');
        fireEvent.change(power, { target: { value: '' } });
        fireEvent.blur(power);
        expect(props.onChange).toHaveBeenLastCalledWith('shape:inv1', { ratedAcPowerKw: undefined });
        const designation = screen.getByLabelText('Designation');
        fireEvent.change(designation, { target: { value: '  INV2 ' } });
        fireEvent.keyDown(designation, { key: 'Enter' });
        fireEvent.blur(designation);
        expect(props.onChange).toHaveBeenLastCalledWith('shape:inv1', { designation: 'INV2' });
    });

    it('turns a symbol a quarter', () => {
        const props = panel({ selection: INVERTER, selectedCount: 1 });
        fireEvent.click(screen.getByRole('button', { name: 'Turn a quarter' }));
        expect(props.onTurn).toHaveBeenCalledWith('shape:inv1');
    });

    it("reads a conductor's route, system and fields, and marks the three a check needs", () => {
        panel({
            selection: { kind: 'conductor', id: 'shape:w1', props: { start: { x: 0, y: 0 }, end: { x: 0, y: 10 }, route: 'straight', system: 'DC', designation: 'W1', lengthM: 18 } },
            selectedCount: 1,
        });
        const inspector = screen.getByRole('region', { name: 'Conductor' });
        expect(within(inspector).getByLabelText('Length (m)')).toHaveValue('18');
        expect(within(inspector).getByRole('status')).toHaveTextContent('2 values the checks need are not filled in.');
        expect(within(inspector).getByText('Route')).toBeInTheDocument();
    });

    it('is read-only for a reader', () => {
        panel({ editable: false, selection: INVERTER, selectedCount: 1 });
        expect(screen.getByLabelText('Rated AC power (kW)')).toBeDisabled();
        expect(screen.queryByRole('button', { name: 'Turn a quarter' })).toBeNull();
    });
});

describe('the parsing', () => {
    it('reads a typed number against its field', () => {
        const spec = { kind: 'number' as const, unit: 'V' as const, min: 0, max: 1500 };
        expect(parseFieldNumber('12,5', spec)).toEqual({ ok: true, value: 12.5 });
        expect(parseFieldNumber('', spec)).toEqual({ ok: true, value: undefined });
        expect(parseFieldNumber('1e3', spec)).toEqual({ ok: false, problem: 'number' });
        expect(parseFieldNumber('1501', spec)).toEqual({ ok: false, problem: 'range' });
        expect(parseFieldNumber('2.5', { ...spec, integer: true })).toEqual({ ok: false, problem: 'whole' });
    });

    it("names an option's message key", () => {
        expect(optionKey('lead-acid')).toBe('leadAcid');
        expect(optionKey('1+2')).toBe('v1Plus2');
        expect(optionKey('TN-C-S')).toBe('TNCS');
    });
});

describe('the line style (4.6h)', () => {
    it('offers single-line and multi-line while the drawing holds no conductor, and changes it on request', () => {
        const onChange = jest.fn();
        panel({ lineStyle: { value: 'singleLine', changeable: true, onChange } });
        const section = screen.getByRole('region', { name: 'Line style' });
        expect(within(section).getByRole('radio', { name: 'Single-line' })).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(within(section).getByRole('radio', { name: 'Multi-line' }));
        expect(onChange).toHaveBeenCalledWith('multiLine');
    });

    it('says why it cannot change once the drawing holds a conductor, and only reads it to a reader', () => {
        panel({ lineStyle: { value: 'multiLine', changeable: false, onChange: jest.fn() } });
        let section = screen.getByRole('region', { name: 'Line style' });
        expect(within(section).queryByRole('radio')).toBeNull();
        expect(within(section).getByText('Multi-line')).toBeInTheDocument();
        expect(within(section).getByText("Remove the drawing's conductors to change its line style.")).toBeInTheDocument();
        document.body.innerHTML = '';
        panel({ editable: false, lineStyle: { value: 'multiLine', changeable: true, onChange: jest.fn() } });
        section = screen.getByRole('region', { name: 'Line style' });
        expect(within(section).queryByRole('radio')).toBeNull();
        expect(within(section).queryByText("Remove the drawing's conductors to change its line style.")).toBeNull();
    });
});
